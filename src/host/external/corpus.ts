import { createHash } from 'node:crypto'
import { formatExternalSessionId, isSelectableRemoteHostId, parseExternalSessionId, type ExternalSourceKind } from '../../shared/external'
import type { FleetFamilyRow } from '../../shared/types'
import type { ColdReadGate } from '../coldRead'
import { resolveBounds, type Config } from '../config'
import type { SessionQueryFace } from '../faces'
import { overviewFoldVersions } from '../overviewCache'
import { headerFactsOf, hostSessionOf, type HeaderFacts, type HostSession, type SessionMaterialization } from '../overviewCorpus'
import { asRecord } from '../record'
import { loadCachedCatalogEdges, loadCachedExternalHeads, loadExternalSessions } from './cache'
import { externalEnabled, remotePreferencesOf, type ExternalRegistry } from './registry'
import { parseRemotePaseoConfig, resolveRemotePaseoSpecs } from './remoteConfig'
import type { RemoteMirrorManager } from './remoteMirror'
import { hostFieldsOf } from './remoteScope'
import type { RemotePaseoSpec } from './remoteTypes'
import { mergeTopology, overlaySession, type DiscoveredCatalogEdge, type ExternalTopology } from './topology'
import type { OrchestratorNode, OrchestratorSnapshot } from './types'

const SCAN_TTL_MS = 20_000
const IDLE_MS = 20_000
const REMOTE_REFRESH_MS = 300_000
const HARNESS_SOURCES = new Set<ExternalSourceKind>(['claude', 'codex', 'antigravity'])
const PASEO_SOURCE = new Set<ExternalSourceKind>(['paseo'])

export interface ExternalOverview {
  sessions: readonly HostSession[]
  overlays: ExternalTopology['overlays']
  revision: string
  complete: boolean
  pending: number
  hostLabels?: Record<string, string>
}

type Discovery = Awaited<ReturnType<ExternalRegistry['discoverAll']>>

interface OverviewState {
  topology: ExternalTopology
  rows: Map<string, HostSession>
  complete: boolean
  pending: number
  hostLabels?: Record<string, string>
  view?: ExternalOverview
}

interface Scope {
  key: string
  expires: number
  controller: AbortController
  active: number
  paseo?: Promise<Discovery>
  cachedEdges?: Promise<DiscoveredCatalogEdge[]>
  pointTopology?: Promise<ExternalTopology>
  overview?: Promise<OverviewState | undefined>
  state?: OverviewState
}

type ResolveRemotes = (raw: string, saved: boolean, signal: AbortSignal) => Promise<readonly RemotePaseoSpec[]>

interface RemoteRefresh {
  raw: string
  saved: boolean
  expires: number
  ready: boolean
  controller: AbortController
}

function revisionOf(sessions: readonly HostSession[], overlays: ExternalTopology['overlays'], hostLabels?: Record<string, string>): string {
  const hash = createHash('sha256')
  for (const { id, signature, title, cwd, updatedAt, parentSession, origin, fidelity, cotFidelity, hostId, hostLabel } of sessions) {
    hash.update(JSON.stringify([id, signature, title, cwd, updatedAt, parentSession, origin, fidelity, cotFidelity, hostId, hostLabel]))
  }
  for (const entry of overlays) hash.update(JSON.stringify(entry))
  if (hostLabels !== undefined) hash.update(JSON.stringify(hostLabels))
  return hash.digest('hex')
}

function viewOf(state: OverviewState): ExternalOverview {
  if (state.view !== undefined) return state.view
  const { pending, hostLabels, topology: { overlays } } = state
  const sessions = [...state.rows.values()]
  return state.view = {
    sessions,
    overlays,
    pending,
    complete: state.complete && pending === 0,
    revision: revisionOf(sessions, overlays, hostLabels),
    ...(hostLabels === undefined ? {} : { hostLabels }),
  }
}

function matchesNode(node: OrchestratorNode, ids: ReadonlySet<string>): boolean {
  if (ids.has(node.session.id)) return true
  const ref = node.targetRef
  if (ref === undefined) return false
  return ref.harness === 'dsh'
    ? node.session.hostId === undefined && ids.has(ref.nativeSessionId)
    : ids.has(formatExternalSessionId(ref.harness, ref.nativeSessionId, node.session.hostId))
}

export class ExternalCorpus {
  private readonly bounds
  private readonly versions
  private scope?: Scope
  private idle?: ReturnType<typeof setTimeout>
  private writeTail = Promise.resolve()
  private disposed = false
  private remoteRefresh?: RemoteRefresh
  private remoteSpecs: readonly RemotePaseoSpec[] = []

  constructor(
    private readonly registry: ExternalRegistry,
    private readonly coldReads: ColdReadGate,
    private readonly config: Config,
    private readonly queryOf: () => SessionQueryFace | undefined,
    private readonly onChange?: () => void,
    private readonly mirrors?: RemoteMirrorManager,
    private readonly resolveRemotes: ResolveRemotes = (raw, saved, signal) => resolveRemotePaseoSpecs(raw, saved, undefined, signal),
  ) {
    this.bounds = { ...resolveBounds(config), headOnly: true }
    this.versions = overviewFoldVersions(config)
  }

  private release(): void {
    this.scope?.controller.abort()
    delete this.scope
    clearTimeout(this.idle)
    delete this.idle
  }

  dispose(): void {
    this.disposed = true
    this.release()
    this.remoteRefresh?.controller.abort()
    delete this.remoteRefresh
    void this.mirrors?.dispose()
  }

  private configureRemotes(mirrors: RemoteMirrorManager, specs = this.remoteSpecs, resolvedSaved = false): void {
    if (specs !== this.remoteSpecs && JSON.stringify(specs) !== JSON.stringify(this.remoteSpecs)) {
      this.remoteSpecs = specs
      mirrors.configure(specs)
    } else if (!resolvedSaved) return
    this.registry.noteRemoteChange()
    this.onChange?.()
  }

  refreshRemotes(syncHost?: string): void {
    const mirrors = this.mirrors
    if (mirrors === undefined || this.disposed) return
    const previous = this.remoteRefresh
    if (!externalEnabled(this.config)) {
      previous?.controller.abort()
      delete this.remoteRefresh
      this.configureRemotes(mirrors, [])
      return
    }
    const forceHost = isSelectableRemoteHostId(syncHost) ? syncHost : undefined
    const preferences = remotePreferencesOf(this.config)
    const { raw, saved } = preferences
    const same = previous?.raw === raw && previous.saved === saved
    if (same && Date.now() < previous.expires) {
      if (forceHost !== undefined) void mirrors.syncHost(forceHost, { force: true })
      return
    }
    previous?.controller.abort()
    const controller = new AbortController()
    const refresh: RemoteRefresh = { ...preferences, expires: Infinity, ready: !saved || (same && previous.ready), controller }
    this.remoteRefresh = refresh
    if (!same) this.configureRemotes(mirrors, parseRemotePaseoConfig(raw))
    if (raw === '' && !saved) {
      refresh.expires = Date.now() + REMOTE_REFRESH_MS
      return
    }
    const { signal } = controller
    let resolved = false
    void (async () => {
      try {
        const specs = await this.resolveRemotes(raw, saved, signal).catch(() => undefined)
        if (signal.aborted) return
        resolved = specs !== undefined
        const resolvedSaved = !refresh.ready
        refresh.ready = true
        this.configureRemotes(mirrors, specs, resolvedSaved)
        if (forceHost !== undefined) await mirrors.syncHost(forceHost, { force: true, signal })
        else await mirrors.syncAll({ signal })
      } finally {
        refresh.expires = Date.now() + (resolved ? REMOTE_REFRESH_MS : SCAN_TTL_MS)
      }
    })().catch(() => {})
  }

  private sweep(scope: Scope): void {
    if (this.scope !== scope) return
    clearTimeout(this.idle)
    delete this.idle
    if (scope.active > 0) return
    this.idle = setTimeout(() => { this.release() }, IDLE_MS)
    this.idle.unref()
  }

  private current(scope: Scope): boolean {
    return this.scope === scope && this.registry.discoveryKey() === scope.key
  }

  private async run<T>(scope: Scope, job: () => Promise<T>): Promise<T> {
    scope.active++
    this.sweep(scope)
    try {
      return await job()
    } finally {
      scope.active--
      scope.expires = Date.now() + SCAN_TTL_MS
      this.sweep(scope)
    }
  }

  private scopeOf(): Scope | undefined {
    this.refreshRemotes()
    const key = this.disposed ? null : this.registry.discoveryKey()
    if (key === null) {
      this.release()
      return undefined
    }
    const existing = this.scope
    if (existing?.key === key && (existing.active > 0 || Date.now() < existing.expires)) {
      this.sweep(existing)
      return existing
    }
    this.release()
    return this.scope = { key, expires: Date.now() + SCAN_TTL_MS, controller: new AbortController(), active: 0 }
  }

  private paseoOf(scope: Scope): Promise<Discovery> {
    return scope.paseo ??= this.run(scope, () => this.registry.discoverAll(PASEO_SOURCE)).catch((error: unknown) => {
      delete scope.paseo
      throw error
    })
  }

  private cachedEdgesOf(scope: Scope): Promise<DiscoveredCatalogEdge[]> {
    return scope.cachedEdges ??= this.run(scope, () => loadCachedCatalogEdges())
  }

  private async nativeOf(topologies: readonly OrchestratorSnapshot[]): Promise<HeaderFacts[]> {
    const native: HeaderFacts[] = []
    if (topologies.some(({ nodes }) => nodes.some(node => node.session.hostId === undefined && node.targetRef?.harness === 'dsh'))) {
      try {
        const records = await this.queryOf()?.listSessions()
        if (Array.isArray(records)) {
          for (const item of records as unknown[]) {
            const header = asRecord(asRecord(item)?.header)
            const facts = header === null ? null : headerFactsOf(header)
            if (facts !== null) native.push(facts)
          }
        }
      } catch {
      }
    }
    return native
  }

  private async mergePoint(
    topologies: readonly OrchestratorSnapshot[],
    cachedEdges: readonly DiscoveredCatalogEdge[],
  ): Promise<ExternalTopology> {
    const sources = new Set<ExternalSourceKind>()
    for (const { nodes } of topologies) {
      for (const { targetRef } of nodes) {
        if (targetRef !== undefined && targetRef.harness !== 'dsh') sources.add(targetRef.harness)
      }
    }
    for (const { parentId, childId } of cachedEdges) {
      for (const id of [parentId, childId]) {
        const parsed = parseExternalSessionId(id)?.source
        if (parsed !== undefined && parsed !== 'paseo') sources.add(parsed)
      }
    }
    const [{ harnesses }, native] = await Promise.all([
      this.registry.discoverAll(sources),
      this.nativeOf(topologies),
    ])
    return mergeTopology(harnesses.flatMap(source => source.sessions), topologies, native, cachedEdges)
  }

  async topology(ids?: readonly string[]): Promise<ExternalTopology | undefined> {
    const scope = this.scopeOf()
    if (scope === undefined) return
    if (scope.state !== undefined) return scope.state.topology
    try {
      const [{ topologies }, cachedEdges] = await Promise.all([this.paseoOf(scope), this.cachedEdgesOf(scope)])
      if (!this.current(scope)) return
      const requested = ids === undefined ? undefined : new Set(ids)
      const hasCachedEdge = cachedEdges.length > 0
        && (requested === undefined || cachedEdges.some(edge => requested.has(edge.parentId) || requested.has(edge.childId)))
      const hasPaseo = topologies.some(({ nodes }) => nodes.length > 0)
        && (requested === undefined || topologies.some(({ nodes }) => nodes.some(node => matchesNode(node, requested))))
      if (!hasPaseo && !hasCachedEdge) return
      if (!hasCachedEdge && !topologies.some(({ edges }) => edges.length > 0)) {
        const snapshots = topologies.map(snapshot => ({
          ...snapshot, nodes: snapshot.nodes.filter(node => requested?.has(node.session.id) === true),
        }))
        return snapshots.some(({ nodes }) => nodes.length > 0) ? mergeTopology([], snapshots, []) : undefined
      }
      const merged = await (scope.pointTopology ??= this.run(scope, () => this.mergePoint(topologies, cachedEdges)))
      if (this.current(scope)) return merged
    } catch {
      delete scope.pointTopology
    }
  }

  async familyOf(id: string): Promise<FleetFamilyRow[] | undefined> {
    const family = (await this.topology([id]))?.familyOf(id)
    if (family !== undefined || this.scope?.state !== undefined) return family
    const source = parseExternalSessionId(id)?.source
    const scope = this.scopeOf()
    if (source === undefined || source === 'paseo' || scope === undefined) return
    try {
      const { harnesses } = await this.run(scope, () => this.registry.discoverAll(new Set([source])))
      if (!this.current(scope)) return
      return mergeTopology(harnesses.flatMap(harness => harness.sessions), undefined, []).familyOf(id)
    } catch {
      return undefined
    }
  }

  headOf(id: string): HostSession | undefined {
    const scope = this.scope
    if (scope === undefined || !this.current(scope) || Date.now() >= scope.expires) return undefined
    const session = scope.state?.rows.get(id)
    return session?.fidelity === 'metadata-only' ? undefined : session
  }

  cachedHeads(ids: ReadonlySet<string>): Promise<Map<string, SessionMaterialization>> {
    if (this.disposed || !externalEnabled(this.config)) return Promise.resolve(new Map<string, SessionMaterialization>())
    const scope = this.scope
    const rows = scope !== undefined && this.current(scope) && Date.now() < scope.expires ? scope.state?.rows : undefined
    const wanted = rows === undefined ? ids : new Set([...ids].filter(id => !rows.has(id)))
    return loadCachedExternalHeads(wanted)
  }

  async read(): Promise<ExternalOverview | undefined> {
    const scope = this.scopeOf()
    if (scope === undefined) return
    const state = await (scope.overview ??= this.run(scope, () => this.materialize(scope)).catch((error: unknown) => {
      delete scope.overview
      if (!scope.controller.signal.aborted) throw error
      return undefined
    }))
    if (state !== undefined && this.current(scope)) return viewOf(state)
  }

  private async materialize(scope: Scope): Promise<OverviewState | undefined> {
    const [harnesses, paseo] = await Promise.all([
      this.registry.discoverAll(HARNESS_SOURCES),
      this.paseoOf(scope),
    ])
    if (!this.current(scope)) return
    const native = await this.nativeOf(paseo.topologies)
    const signal = scope.controller.signal
    const { remotes } = this.registry.sources()
    const complete = harnesses.complete && paseo.complete && (this.remoteRefresh?.ready ?? true)
    const { refs, sessions, catalogEdges, foldPending } = await loadExternalSessions(harnesses.harnesses, complete, this.versions, signal)
    if (!this.current(scope)) return
    const edges = [...catalogEdges]
    let topology = mergeTopology(refs, paseo.topologies, native, edges)
    const pending = sessions.reduce((count, session) => count + Number(session.activity === null), 0)
    for (const [id, { meta }] of topology.stubs) {
      const facts = headerFactsOf({ ...meta }) as HeaderFacts
      const session = hostSessionOf(id, facts, '', meta.title === undefined ? {} : { title: meta.title })
      sessions.push({ ...session, updatedAt: meta.updatedAt, source: 'paseo', fidelity: meta.fidelity, cotFidelity: meta.cotFidelity, ...hostFieldsOf(meta) })
    }
    const decorated = (session: HostSession): HostSession => {
      const overlay = topology.overlays.get(session.id)
      return overlay === undefined ? session : overlaySession(session, overlay)
    }
    sessions.sort((left, right) => left.id.localeCompare(right.id))
    const baseRows = new Map(sessions.map(session => [session.id, session]))
    const state: OverviewState = {
      topology,
      rows: new Map(sessions.map(session => [session.id, decorated(session)])),
      complete,
      pending,
      ...(remotes === undefined ? {} : { hostLabels: Object.fromEntries(remotes.map(({ hostId, label }) => [hostId, label])) }),
    }
    scope.state = state
    const run = this.writeTail.then(() => this.run(scope, () => foldPending(this.coldReads, this.bounds, (session, discovered) => {
      if (!this.current(scope)) {
        scope.controller.abort()
        return
      }
      baseRows.set(session.id, session)
      if (discovered.length > 0) {
        for (const edge of discovered) edges.push(edge)
        topology = mergeTopology(refs, paseo.topologies, native, edges)
        state.topology = topology
        for (const { childId } of discovered) {
          const base = baseRows.get(childId)
          if (base !== undefined) state.rows.set(childId, decorated(base))
        }
      }
      state.rows.set(session.id, decorated(session))
      state.pending--
      delete state.view
      this.onChange?.()
    })))
    this.writeTail = run.catch(() => {})
    return state
  }
}
