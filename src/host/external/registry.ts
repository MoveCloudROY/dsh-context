import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'
import {
  formatExternalSessionId,
  type ExternalContentBlock,
  type ExternalContentResponse,
  type ExternalSessionId,
  type ExternalSourceKind,
  type ExternalSourceSummary,
  type RemoteHostSummary,
  type RemotePrepareResult,
  parseExternalSessionId,
} from '../../shared/external'
import type { Config } from '../config'
import { asRecord } from '../record'
import { nativeEventOf } from './events'
import type { RemoteMirrorManager } from './remoteMirror'
import { adapterSession, scopeCatalog, scopeMeta } from './remoteScope'
import { appendDelegations, type ExternalTopology } from './topology'
import type {
  CanonicalEvent,
  DiscoveredExternalSession,
  ExternalContentQuery,
  HarnessAdapter,
  OrchestratorAdapter,
  OrchestratorNode,
  OrchestratorSnapshot,
  OrchestratorTargetRef,
} from './types'

const INDEX_LIMIT = 2_048
const INDEX_ENTRY_CHARS = 4_096
const INDEX_TTL_MS = 20_000
const OBSERVATION_LIMIT = 2
const OBSERVATION_BYTES = 16 * 1024 * 1024
const DEFAULT_CONTENT_CHARS = 16_384
const MAX_CONTENT_CHARS = 65_536
const PRIORITY_SYNC_MS = 10_000
const PRIORITY_RETRY_MS = 30_000
const PRIORITY_LOOKUP_LIMIT = 64
const PREPARE_WAIT_MS = 2_000

const ROOT_FIELDS = {
  claude: 'externalClaudeDir',
  codex: 'externalCodexDir',
  antigravity: 'externalAntigravityDir',
  paseo: 'externalPaseoDir',
} as const

type Adapter = HarnessAdapter | OrchestratorAdapter
export interface HarnessDiscovery {
  adapter: HarnessAdapter
  root: string
  sessions: readonly DiscoveredExternalSession[]
}

interface SourceDiscovery {
  sessions: Iterable<DiscoveredExternalSession>
  harness?: HarnessDiscovery
  topology?: OrchestratorSnapshot
  targets?: ReadonlyMap<string, OrchestratorTargetRef>
}

type ContentRequest = Omit<ExternalContentQuery, 'maxChars'> & { maxChars?: number }

interface SourceScope {
  adapter: Adapter
  source: ExternalSourceKind
  root: string
  complete: boolean
  remote?: { hostId: string; label: string; root: string; canonicalRoot?: Promise<string> }
  scan?: Promise<SourceDiscovery | null>
}

interface IndexEntry {
  scope: SourceScope
  session: DiscoveredExternalSession
  read?: symbol
  target?: OrchestratorTargetRef
}

type Observation = ReturnType<typeof observationOf>

interface CachedObservation {
  entry: IndexEntry
  revision: string
  observation: Observation
  bytes: number
}

function preferenceOf(value: unknown): unknown {
  const field = value as { get?: () => unknown } | null | undefined
  return typeof field?.get === 'function' ? field.get() : value
}

export function externalEnabled(config: Config): boolean {
  return preferenceOf(config.externalSources) !== 'off'
}

export function remotePreferencesOf(config: Config): { raw: string; saved: boolean } {
  const raw = preferenceOf(config.externalPaseoRemotes)
  return { raw: typeof raw === 'string' ? raw : '', saved: preferenceOf(config.externalPaseoSavedHosts) === 'on' }
}

function scopeKey(source: ExternalSourceKind, hostId?: string): string {
  return hostId === undefined ? source : `${source}@${hostId}`
}

function rootOf(config: Config, source: ExternalSourceKind): string {
  const root = preferenceOf(config[ROOT_FIELDS[source]])
  return typeof root === 'string' ? root.trim() : ''
}

function observationOf(
  { scope: { adapter, root }, session: { meta, ref } }: IndexEntry,
  events: readonly ReturnType<typeof nativeEventOf>[],
  stamp: string,
) {
  const { id, createdAt, cwd, parentSession, origin, inheritedEventCount = 0 } = meta
  return {
    source: 'cold' as const,
    revision: createHash('sha256').update(JSON.stringify([adapter.version, root, ref, stamp, createdAt, inheritedEventCount])).digest('hex'),
    header: {
      version: 4,
      id,
      createdAt,
      isSeeded: inheritedEventCount > 0,
      ...(cwd === undefined ? {} : { cwd }),
      ...(parentSession === undefined ? {} : { parentSession }),
      ...(origin === undefined ? {} : { origin }),
    },
    inheritedEventCount,
    events,
    cursor: events.length - 1,
    [Symbol.dispose]() {},
  }
}

function dataBytesOf(value: CanonicalEvent['data'], budget: number, depth = 0): number {
  if (typeof value === 'string') return value.length * 2 + 16
  if (value === null || typeof value !== 'object') return 8
  if (depth >= 32) return OBSERVATION_BYTES + 1
  let bytes = 32
  const fields = value as Readonly<Record<string, CanonicalEvent['data']>>
  for (const key in fields) {
    bytes += key.length * 2 + 24 + dataBytesOf(fields[key], budget - bytes, depth + 1)
    if (bytes > budget) break
  }
  return bytes
}

function observationBytesOf(events: readonly CanonicalEvent[]): number {
  let bytes = 128 + events.length * 128
  for (const event of events) {
    if (bytes > OBSERVATION_BYTES) break
    bytes += event.type.length * 2 + (event.sourceEventSeqs?.length ?? 0) * 8 + dataBytesOf(event.data, OBSERVATION_BYTES - bytes)
  }
  return bytes
}

function clipContent(response: ExternalContentResponse, maxChars: number): ExternalContentResponse {
  const blocks: ExternalContentBlock[] = []
  let remaining = maxChars
  for (const { kind, text } of response.blocks) {
    if (remaining === 0) return { blocks, truncated: true }
    blocks.push({ kind, text: text.slice(0, remaining) })
    if (text.length > remaining) return { blocks, truncated: true }
    remaining -= text.length
  }
  return { blocks, truncated: response.truncated }
}

function stubsOf(nodes: readonly OrchestratorNode[], remote: boolean): Iterable<DiscoveredExternalSession> {
  return {
    *[Symbol.iterator]() {
      for (const { id, session } of nodes) {
        if (remote) yield { meta: { ...session, fidelity: 'metadata-only', cotFidelity: 'none' }, ref: id }
        else if (session.fidelity === 'metadata-only') yield { meta: session, ref: id }
      }
    },
  }
}

function entryOf(scope: SourceScope, session: DiscoveredExternalSession, discovery: SourceDiscovery): IndexEntry {
  const target = discovery.targets?.get(session.meta.id)
  return { scope, session, ...(target === undefined ? {} : { target }) }
}

export class ExternalRegistry {
  private readonly adapters = new Map<ExternalSourceKind, Adapter>()
  private readonly scopes = new Map<string, SourceScope>()
  private readonly index = new Map<string, IndexEntry>()
  private readonly observations = new Map<string, CachedObservation>()
  private readonly remoteLookups = new Map<string, Promise<void> | number>()
  private expiry: ReturnType<typeof setTimeout> | undefined
  private disposed = false
  private generation = 0
  private topology?: (ids: readonly string[]) => Promise<ExternalTopology | undefined>

  constructor(private readonly config: Config = {}, private readonly mirrors?: RemoteMirrorManager) {}

  register(adapter: Adapter): void {
    if (this.disposed) return
    const source = 'harness' in adapter ? adapter.harness : adapter.orchestrator
    this.generation++
    this.adapters.set(source, adapter)
    for (const [key, scope] of this.scopes) {
      if (scope.source === source) {
        this.scopes.delete(key)
        this.clearRefs(scope)
      }
    }
    this.observations.clear()
  }

  setTopology(load: (ids: readonly string[]) => Promise<ExternalTopology | undefined>): void {
    this.topology = load
  }

  noteRemoteChange(hostId?: string): void {
    this.generation++
    if (hostId === undefined) this.remoteLookups.clear()
    for (const [key, scope] of this.scopes) {
      if (scope.remote !== undefined && (hostId === undefined || scope.remote.hostId === hostId)) {
        this.scopes.delete(key)
        this.clearRefs(scope)
      }
    }
    for (const [id, { entry }] of this.observations) {
      const remote = entry.scope.remote
      if (remote !== undefined && (hostId === undefined || remote.hostId === hostId)) this.observations.delete(id)
    }
  }

  discoveryKey(): string | null {
    if (this.disposed || !externalEnabled(this.config)) return null
    const roots = [...this.adapters.keys()].map(source => rootOf(this.config, source))
    return JSON.stringify([this.generation, remotePreferencesOf(this.config), roots])
  }

  async discoverAll(sources: ReadonlySet<ExternalSourceKind>) {
    const adapters = [...this.adapters].filter(([source]) => sources.has(source))
    const scopeList = adapters.map(([source, adapter]) => this.scopeOf(source, adapter))
    for (const { hostId } of this.mirrors?.hosts() ?? []) {
      const roots = this.mirrors?.mirrorRoots(hostId)
      if (roots === undefined) continue
      for (const [source, adapter] of adapters) scopeList.push(this.scopeOf(source, adapter, roots))
    }
    const scans = await Promise.all(scopeList.map(async (scope) => {
      try {
        return await this.scanOf(scope)
      } catch {
        return null
      }
    }))
    const harnesses: HarnessDiscovery[] = []
    const topologies: OrchestratorSnapshot[] = []
    let topology: OrchestratorSnapshot | undefined
    for (const [index, scan] of scans.entries()) {
      if (scan?.harness !== undefined) harnesses.push(scan.harness)
      if (scan?.topology !== undefined) {
        topologies.push(scan.topology)
        if (scopeList[index].remote === undefined) topology = scan.topology
      }
    }
    return { harnesses, ...(topology === undefined ? {} : { topology }), topologies, complete: scans.every(scan => scan !== null) }
  }

  sources(config = this.config): { enabled: boolean; sources: ExternalSourceSummary[]; remotes?: RemoteHostSummary[] } {
    const enabled = externalEnabled(config)
    const sources = Array.from(this.adapters, ([source, adapter]) => ({
      source, version: adapter.version, enabled, configuredRoot: rootOf(config, source) !== '',
    }))
    const remotes = enabled ? this.mirrors?.hosts() ?? [] : []
    return { enabled, sources, ...(remotes.length === 0 ? {} : { remotes }) }
  }

  dispose(): void {
    this.disposed = true
    delete this.topology
    this.adapters.clear()
    this.scopes.clear()
    this.index.clear()
    this.observations.clear()
    this.remoteLookups.clear()
    clearTimeout(this.expiry)
    this.expiry = undefined
  }

  private current(scope: SourceScope): boolean {
    return this.scopes.get(scopeKey(scope.source, scope.remote?.hostId)) === scope && externalEnabled(this.config)
      && (scope.remote !== undefined || rootOf(this.config, scope.source) === scope.root)
  }

  private clearRefs(scope: SourceScope): void {
    for (const [id, entry] of this.index) {
      if (entry.scope === scope) this.index.delete(id)
    }
  }

  private scopeOf(source: ExternalSourceKind, adapter: Adapter, roots?: NonNullable<ReturnType<RemoteMirrorManager['mirrorRoots']>>): SourceScope {
    const root = roots === undefined ? rootOf(this.config, source) : roots[source]
    const key = scopeKey(source, roots?.hostId)
    const previous = this.scopes.get(key)
    if (previous?.root === root && previous.remote?.label === roots?.label) return previous
    if (previous !== undefined) this.clearRefs(previous)
    const scope: SourceScope = {
      source,
      adapter,
      root,
      complete: false,
      ...(roots === undefined ? {} : { remote: { hostId: roots.hostId, label: roots.label, root: roots.root } }),
    }
    this.scopes.set(key, scope)
    return scope
  }

  private armExpiry(): void {
    if (this.expiry === undefined) {
      this.expiry = setTimeout(() => {
        this.expiry = undefined
        this.index.clear()
        this.observations.clear()
        for (const scope of this.scopes.values()) scope.complete = false
      }, INDEX_TTL_MS)
      this.expiry.unref()
    }
  }

  private remember(entry: IndexEntry): boolean {
    if (JSON.stringify([entry.scope.root, entry.session]).length > INDEX_ENTRY_CHARS) return false
    const id = entry.session.meta.id
    this.index.delete(id)
    this.index.set(id, entry)
    if (this.index.size <= INDEX_LIMIT) return true
    const [oldId, oldest] = this.index.entries().next().value as [string, IndexEntry]
    this.index.delete(oldId)
    oldest.scope.complete = false
    return oldest.scope !== entry.scope
  }

  private async discover(scope: SourceScope): Promise<SourceDiscovery | null> {
    const { source, adapter, root, remote } = scope
    let discovered: SourceDiscovery
    if ('harness' in adapter) {
      const matches = (await adapter.discover({ root })).filter(({ meta }) => {
        const parsed = parseExternalSessionId(meta.id)
        return parsed?.source === source && parsed.hostId === undefined
      })
      const sessions = remote === undefined ? matches : matches.map(session => ({
        ...session, meta: scopeMeta(session.meta, remote.hostId, remote.label),
      }))
      discovered = { sessions, harness: { sessions, adapter, root } }
    } else {
      const snapshot = await adapter.discoverTopology({ root })
      if (remote === undefined) {
        discovered = { sessions: stubsOf(snapshot.nodes, false), topology: snapshot }
      } else {
        const targets = new Map<string, OrchestratorTargetRef>()
        const nodes = snapshot.nodes.map((node) => {
          const session = scopeMeta(node.session, remote.hostId, remote.label)
          if (node.targetRef !== undefined) targets.set(session.id, node.targetRef)
          return { ...node, session }
        })
        discovered = { sessions: stubsOf(nodes, true), topology: { ...snapshot, nodes }, targets }
      }
    }

    if (!this.current(scope)) return null
    this.clearRefs(scope)
    let complete = true
    for (const session of discovered.sessions) {
      const parsed = parseExternalSessionId(session.meta.id)
      if (parsed?.source !== source || parsed.hostId !== remote?.hostId) continue
      if (!this.remember(entryOf(scope, session, discovered))) complete = false
    }
    scope.complete = complete
    this.armExpiry()
    return discovered
  }

  private scanOf(scope: SourceScope): Promise<SourceDiscovery | null> {
    return scope.scan ??= this.discover(scope).finally(() => { delete scope.scan })
  }

  private indexed(scope: SourceScope, sessionId: string): IndexEntry | null | undefined {
    return this.index.get(sessionId) ?? (scope.complete ? null : undefined)
  }

  private async find(sessionId: string): Promise<IndexEntry | null> {
    const id = parseExternalSessionId(sessionId)
    if (id === null || !externalEnabled(this.config)) return null
    const { source, hostId } = id
    const adapter = this.adapters.get(source)
    if (adapter === undefined) return null
    const roots = hostId === undefined ? undefined : this.mirrors?.mirrorRoots(hostId)
    if (hostId !== undefined && roots === undefined) return null
    const scope = this.scopeOf(source, adapter, roots)
    const hit = this.indexed(scope, sessionId)
    if (hit !== undefined) return hit
    const discovered = await this.scanOf(scope)
    if (discovered === null || !this.current(scope)) return null
    const cached = this.indexed(scope, sessionId)
    if (cached !== undefined) return cached
    for (const session of discovered.sessions) {
      if (session.meta.id !== sessionId) continue
      const entry = entryOf(scope, session, discovered)
      this.remember(entry)
      return entry
    }
    return null
  }

  private async lookup(sessionId: string): Promise<IndexEntry | null> {
    const entry = await this.find(sessionId)
    const hostId = entry?.scope.remote?.hostId
    const target = entry?.target
    if (hostId === undefined || target === undefined || target.harness === 'dsh') return entry
    return await this.find(formatExternalSessionId(target.harness, target.nativeSessionId, hostId)) ?? entry
  }

  private resolvePrepared(entry: IndexEntry | null): RemotePrepareResult | null {
    if (entry !== null && entry.scope.source !== 'paseo') {
      const { id, fidelity, cotFidelity } = entry.session.meta
      return { status: 'ready', sessionId: id, fidelity, cotFidelity }
    }
    if (entry !== null && (entry.target === undefined || entry.target.harness === 'dsh')) {
      return { status: 'metadata-only' }
    }
    return null
  }

  private acquireLookup(
    hostId: string,
    key: string,
    sessionId: string,
    run: () => Promise<boolean>,
  ): Promise<void> | 'cooldown' | 'full' {
    const previous = this.remoteLookups.get(key)
    if (typeof previous === 'number') {
      if (Date.now() < previous) return 'cooldown'
      this.remoteLookups.delete(key)
    } else if (previous !== undefined) {
      return previous
    }
    if (this.remoteLookups.size >= PRIORITY_LOOKUP_LIMIT) {
      const completed = [...this.remoteLookups].find(([, value]) => typeof value === 'number')
      if (completed === undefined) return 'full'
      this.remoteLookups.delete(completed[0])
    }
    const generation = this.generation
    const sync = Promise.resolve().then(async () => {
      try {
        const synced = await run()
        if (synced && this.generation === generation) this.noteRemoteChange(hostId)
        const refreshed = await this.lookup(sessionId)
        if (refreshed !== null && refreshed.scope.source !== 'paseo' && this.remoteLookups.get(key) === sync) {
          this.remoteLookups.delete(key)
        }
      } finally {
        if (!this.disposed && this.remoteLookups.get(key) === sync) this.remoteLookups.set(key, Date.now() + PRIORITY_RETRY_MS)
      }
    })
    this.remoteLookups.set(key, sync)
    return sync
  }

  async prepareRemote(sessionId: string): Promise<void> {
    const parsed = parseExternalSessionId(sessionId)
    const mirrors = this.mirrors
    if (this.disposed || parsed?.hostId === undefined || mirrors === undefined || !externalEnabled(this.config)) return
    const { hostId } = parsed
    if (mirrors.mirrorRoots(hostId) === undefined) return
    try {
      const entry = await this.lookup(sessionId)
      if (entry !== null && (entry.scope.source !== 'paseo' || entry.target?.harness === 'dsh')) return
      const nativeId = entry?.target?.nativeSessionId ?? parsed.nativeId
      const lookup = this.acquireLookup(
        hostId,
        `${hostId}\0${nativeId}`,
        sessionId,
        () => mirrors.ensureSessionSynced(hostId, nativeId, AbortSignal.timeout(PRIORITY_SYNC_MS)),
      )
      if (typeof lookup !== 'string') await lookup
    } catch {
      return
    }
  }

  async prepareRemoteStatus(
    sessionId: ExternalSessionId,
    options?: { force?: boolean; waitMs?: number },
  ): Promise<RemotePrepareResult> {
    const parsed = parseExternalSessionId(sessionId)
    const mirrors = this.mirrors
    if (this.disposed || parsed?.hostId === undefined || mirrors === undefined || !externalEnabled(this.config)) {
      return { status: 'metadata-only' }
    }
    const { hostId } = parsed
    if (mirrors.mirrorRoots(hostId) === undefined) return { status: 'metadata-only' }
    const entry = await this.lookup(sessionId)
    const immediate = this.resolvePrepared(entry)
    if (immediate !== null) return immediate
    const nativeId = entry?.target?.nativeSessionId ?? parsed.nativeId
    const key = `${hostId}\0${nativeId}`
    if (options?.force === true && typeof this.remoteLookups.get(key) === 'number') this.remoteLookups.delete(key)
    const missing = (): RemotePrepareResult =>
      mirrors.hosts().find(host => host.hostId === hostId)?.status === 'offline'
        ? { status: 'offline' }
        : { status: 'metadata-only' }
    const syncing = (): RemotePrepareResult => {
      const transfer = mirrors.downloadProgress(hostId, nativeId)
      return transfer === undefined ? { status: 'syncing' } : { status: 'syncing', ...transfer }
    }
    const lookup = this.acquireLookup(hostId, key, sessionId, () => mirrors.prioritizeSession(hostId, nativeId))
    if (lookup === 'cooldown') return missing()
    if (lookup === 'full') return syncing()
    let timer: ReturnType<typeof setTimeout> | undefined
    const settled = await Promise.race([
      lookup.then(() => true, () => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => { resolve(false) }, options?.waitMs ?? PREPARE_WAIT_MS)
        timer.unref()
      }),
    ]).finally(() => { clearTimeout(timer) })
    if (!settled) return syncing()
    return this.resolvePrepared(await this.lookup(sessionId)) ?? missing()
  }

  private async touch({ session, scope: { remote } }: IndexEntry): Promise<void> {
    if (remote === undefined) return
    let path = relative(remote.root, session.ref)
    if (path.startsWith(`..${sep}`) || isAbsolute(path)) {
      const root = await (remote.canonicalRoot ??= realpath(remote.root).catch(() => remote.root))
      path = relative(root, session.ref)
    }
    this.mirrors?.touch(remote.hostId, path.split(sep).join('/'))
  }

  private cachedObservation(entry: IndexEntry, revision: string): Observation | undefined {
    const id = entry.session.meta.id
    const cached = this.observations.get(id)
    if (cached?.entry.scope !== entry.scope || cached.entry.session.ref !== entry.session.ref || cached.revision !== revision) {
      return undefined
    }
    if (cached.entry !== entry) {
      cached.entry = entry
      cached.observation = observationOf(entry, cached.observation.events, revision)
    }
    this.observations.delete(id)
    this.observations.set(id, cached)
    return cached.observation
  }

  private rememberObservation(entry: IndexEntry, revision: string, log: readonly CanonicalEvent[], observation: Observation): void {
    const id = entry.session.meta.id
    this.observations.delete(id)
    const bytes = observationBytesOf(log)
    if (bytes > OBSERVATION_BYTES) return
    let total = bytes
    for (const cached of this.observations.values()) total += cached.bytes
    for (const [key, cached] of this.observations) {
      if (this.observations.size < OBSERVATION_LIMIT && total <= OBSERVATION_BYTES) break
      this.observations.delete(key)
      total -= cached.bytes
    }
    this.observations.set(id, { entry, revision, observation, bytes })
  }

  augmentNative(sessionId: string, observation: unknown, topology: ExternalTopology | undefined): unknown {
    try {
      const delegations = topology?.delegationsOf(sessionId)
      if (delegations === undefined || delegations.length === 0) return observation
      const data = asRecord(observation)
      if (!Array.isArray(data?.events)) return observation
      return appendDelegations(observation as Parameters<typeof appendDelegations>[0], delegations)
    } catch {
      return observation
    }
  }

  async observe(sessionId: string, prepared?: ExternalTopology | null): Promise<Observation | null> {
    try {
      const parsed = parseExternalSessionId(sessionId)
      if (parsed === null) return null
      const initial = prepared === undefined ? await this.topology?.([sessionId]) : prepared ?? undefined
      const remote = parsed.hostId === undefined ? undefined : await this.lookup(sessionId)
      const resolvedId = remote?.session.meta.id ?? sessionId
      const topology = resolvedId !== sessionId
        ? await this.topology?.([resolvedId])
        : initial
      const stub = topology?.stubs.get(resolvedId)
      if (remote === undefined && topology !== undefined && parsed.source === 'paseo' && stub === undefined) return null
      const adapter = this.adapters.get('paseo')
      const entry = remote !== undefined ? remote : stub !== undefined && adapter !== undefined
        ? { scope: this.scopeOf('paseo', adapter), session: stub }
        : await this.lookup(sessionId)
      const observation = await this.observeEntry(entry)
      if (observation === null || topology === undefined) return observation
      const overlay = topology.overlays.get(resolvedId)
      const parentSession = overlay?.parentSession
      const decorated = parentSession === undefined ? observation : {
        ...observation, header: { ...observation.header, parentSession, origin: 'subagent' as const },
      }
      return appendDelegations(decorated, topology.delegationsOf(resolvedId))
    } catch {
      return null
    }
  }

  private async observeEntry(entry: IndexEntry | null): Promise<Observation | null> {
    if (entry === null || !this.current(entry.scope)) return null
    const { scope, session } = entry
    const sessionId = session.meta.id
    const { adapter } = scope
    if (!('harness' in adapter)) return observationOf(entry, [], String(session.meta.updatedAt))
    const read = Symbol()
    entry.read = read
    const ref = adapterSession(session)
    await this.touch(entry)
    const stamp = await adapter.stat(ref)
    if (!this.current(scope)) return null
    if (stamp !== null) {
      const cached = this.cachedObservation(entry, stamp.revision)
      if (cached !== undefined) return cached
      const log = await adapter.readEvents(ref)
      if (!this.current(scope)) return null
      if (log !== null) {
        const events = log.events.map(event => nativeEventOf(scopeCatalog(event, scope.remote?.hostId)))
        const observation = observationOf(entry, events, log.revision)
        if (stamp.revision === log.revision && entry.read === read && this.index.get(sessionId) === entry) {
          this.rememberObservation(entry, stamp.revision, log.events, observation)
        }
        return observation
      }
    }
    if (entry.read === read && this.index.get(sessionId) === entry) {
      this.index.delete(sessionId)
      this.observations.delete(sessionId)
      scope.complete = false
    }
    return null
  }

  async readContent(sessionId: ExternalSessionId, query: ContentRequest): Promise<ExternalContentResponse | null> {
    try {
      const entry = await this.lookup(sessionId)
      if (entry === null || !('harness' in entry.scope.adapter) || !this.current(entry.scope)) return null
      const requested = query.maxChars ?? DEFAULT_CONTENT_CHARS
      const maxChars = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, MAX_CONTENT_CHARS) : DEFAULT_CONTENT_CHARS
      await this.touch(entry)
      const value = await entry.scope.adapter.readContent(adapterSession(entry.session), { ...query, maxChars })
      return value === null || !this.current(entry.scope) ? null : clipContent(value, maxChars)
    } catch {
      return null
    }
  }
}
