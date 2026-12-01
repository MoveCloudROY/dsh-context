import { createHash } from 'node:crypto'
import { parseExternalSessionId, type ExternalSourceKind } from '../../shared/external'
import type { FleetFamilyRow } from '../../shared/types'
import type { ColdReadGate } from '../coldRead'
import { resolveBounds, type Config } from '../config'
import type { SessionQueryFace } from '../faces'
import { overviewFoldVersions } from '../overviewCache'
import { headerFactsOf, hostSessionOf, type HeaderFacts, type HostSession } from '../overviewCorpus'
import { asRecord } from '../record'
import { loadExternalSessions } from './cache'
import type { ExternalRegistry } from './registry'
import { mergeTopology, overlaySession, type ExternalTopology } from './topology'
import type { OrchestratorNode, OrchestratorSnapshot } from './types'

const SCAN_TTL_MS = 20_000
const IDLE_MS = 20_000
const HARNESS_SOURCES = new Set<ExternalSourceKind>(['claude', 'codex', 'antigravity'])
const PASEO_SOURCE = new Set<ExternalSourceKind>(['paseo'])

export interface ExternalOverview {
  sessions: readonly HostSession[]
  overlays: ExternalTopology['overlays']
  revision: string
  complete: boolean
  pending: number
}

type Discovery = Awaited<ReturnType<ExternalRegistry['discoverAll']>>

interface OverviewState {
  topology: ExternalTopology
  rows: Map<string, HostSession>
  complete: boolean
  pending: number
  view?: ExternalOverview
}

interface Scope {
  key: string
  expires: number
  controller: AbortController
  active: number
  paseo?: Promise<Discovery>
  pointTopology?: Promise<ExternalTopology>
  overview?: Promise<OverviewState | undefined>
  state?: OverviewState
}

function revisionOf(sessions: readonly HostSession[], overlays: ExternalTopology['overlays']): string {
  const hash = createHash('sha256')
  for (const { id, signature, title, cwd, updatedAt, parentSession, origin, fidelity, cotFidelity } of sessions) {
    hash.update(JSON.stringify([id, signature, title, cwd, updatedAt, parentSession, origin, fidelity, cotFidelity]))
  }
  for (const entry of overlays) hash.update(JSON.stringify(entry))
  return hash.digest('hex')
}

function viewOf(state: OverviewState): ExternalOverview {
  if (state.view !== undefined) return state.view
  const { pending, topology: { overlays } } = state
  const sessions = [...state.rows.values()]
  return state.view = { sessions, overlays, pending, complete: state.complete && pending === 0, revision: revisionOf(sessions, overlays) }
}

function matchesNode(node: OrchestratorNode, ids: ReadonlySet<string>): boolean {
  if (ids.has(node.session.id)) return true
  const ref = node.targetRef
  if (ref === undefined) return false
  return ids.has(ref.harness === 'dsh' ? ref.nativeSessionId : `ext:${ref.harness}:${ref.nativeSessionId}`)
}

export class ExternalCorpus {
  private readonly bounds
  private readonly versions
  private scope?: Scope
  private idle?: ReturnType<typeof setTimeout>
  private writeTail = Promise.resolve()
  private disposed = false

  constructor(
    private readonly registry: ExternalRegistry,
    private readonly coldReads: ColdReadGate,
    config: Config,
    private readonly queryOf: () => SessionQueryFace | undefined,
    private readonly onChange?: () => void,
  ) {
    this.bounds = { ...resolveBounds(config), headOnly: true }
    this.versions = overviewFoldVersions(config)
  }

  private release(): void {
    this.scope?.controller.abort()
    this.scope = undefined
    clearTimeout(this.idle)
    this.idle = undefined
  }

  dispose(): void {
    this.disposed = true
    this.release()
  }

  private sweep(scope: Scope): void {
    if (this.scope !== scope) return
    clearTimeout(this.idle)
    this.idle = undefined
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
      scope.paseo = undefined
      throw error
    })
  }

  private async nativeOf(topology: OrchestratorSnapshot | undefined): Promise<HeaderFacts[]> {
    const native: HeaderFacts[] = []
    if (topology?.nodes.some(node => node.targetRef?.harness === 'dsh') === true) {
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

  private async mergePoint(snapshot: OrchestratorSnapshot): Promise<ExternalTopology> {
    const sources = new Set<ExternalSourceKind>()
    for (const { targetRef } of snapshot.nodes) {
      if (targetRef !== undefined && targetRef.harness !== 'dsh') sources.add(targetRef.harness)
    }
    const [{ harnesses }, native] = await Promise.all([
      this.registry.discoverAll(sources),
      this.nativeOf(snapshot),
    ])
    return mergeTopology(harnesses.flatMap(source => source.sessions), snapshot, native)
  }

  async topology(ids?: readonly string[]): Promise<ExternalTopology | undefined> {
    const scope = this.scopeOf()
    if (scope === undefined) return
    if (scope.state !== undefined) return scope.state.topology
    try {
      const { topology } = await this.paseoOf(scope)
      if (!this.current(scope) || topology === undefined || topology.nodes.length === 0) return
      const requested = ids === undefined ? undefined : new Set(ids)
      if (requested !== undefined && !topology.nodes.some(node => matchesNode(node, requested))) return
      if (topology.edges.length === 0) {
        const nodes = topology.nodes.filter(node => requested?.has(node.session.id) === true)
        return nodes.length === 0 ? undefined : mergeTopology([], { ...topology, nodes }, [])
      }
      const merged = await (scope.pointTopology ??= this.run(scope, () => this.mergePoint(topology)))
      if (this.current(scope)) return merged
    } catch {
      scope.pointTopology = undefined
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

  async read(): Promise<ExternalOverview | undefined> {
    const scope = this.scopeOf()
    if (scope === undefined) return
    const state = await (scope.overview ??= this.run(scope, () => this.materialize(scope)).catch((error: unknown) => {
      scope.overview = undefined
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
    const native = await this.nativeOf(paseo.topology)
    const signal = scope.controller.signal
    const { refs, sessions, foldPending } = await loadExternalSessions(harnesses.harnesses, harnesses.complete, this.versions, signal)
    if (!this.current(scope)) return
    const topology = mergeTopology(refs, paseo.topology, native)
    const pending = sessions.reduce((count, session) => count + Number(session.activity === null), 0)
    for (const [id, { meta }] of topology.stubs) {
      const facts = headerFactsOf({ ...meta }) as HeaderFacts
      const session = hostSessionOf(id, facts, '', { title: meta.title })
      sessions.push({ ...session, updatedAt: meta.updatedAt, source: 'paseo', fidelity: meta.fidelity, cotFidelity: meta.cotFidelity })
    }
    const decorated = (session: HostSession): HostSession => {
      const overlay = topology.overlays.get(session.id)
      return overlay === undefined ? session : overlaySession(session, overlay)
    }
    sessions.sort((left, right) => left.id.localeCompare(right.id))
    const state: OverviewState = {
      topology,
      rows: new Map(sessions.map(session => [session.id, decorated(session)])),
      complete: harnesses.complete && paseo.complete,
      pending,
    }
    scope.state = state
    const run = this.writeTail.then(() => this.run(scope, () => foldPending(this.coldReads, this.bounds, (session) => {
      if (!this.current(scope)) {
        scope.controller.abort()
        return
      }
      state.rows.set(session.id, decorated(session))
      state.pending--
      state.view = undefined
      this.onChange?.()
    })))
    this.writeTail = run.catch(() => {})
    return state
  }
}
