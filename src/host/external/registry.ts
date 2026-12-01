import { createHash } from 'node:crypto'
import {
  type ExternalContentBlock,
  type ExternalContentResponse,
  type ExternalSessionId,
  type ExternalSourceKind,
  type ExternalSourceSummary,
  parseExternalSessionId,
} from '../../shared/external'
import type { Config } from '../config'
import { asRecord } from '../record'
import { nativeEventOf } from './events'
import { appendDelegations, type ExternalTopology } from './topology'
import type {
  CanonicalEvent,
  DiscoveredExternalSession,
  ExternalContentQuery,
  HarnessAdapter,
  OrchestratorAdapter,
  OrchestratorNode,
  OrchestratorSnapshot,
} from './types'

const INDEX_LIMIT = 2_048
const INDEX_ENTRY_CHARS = 4_096
const INDEX_TTL_MS = 20_000
const OBSERVATION_LIMIT = 2
const OBSERVATION_BYTES = 16 * 1024 * 1024
const DEFAULT_CONTENT_CHARS = 16_384
const MAX_CONTENT_CHARS = 65_536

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
}

type ContentRequest = Omit<ExternalContentQuery, 'maxChars'> & { maxChars?: number }

interface SourceScope {
  adapter: Adapter
  source: ExternalSourceKind
  root: string
  complete: boolean
  scan?: Promise<SourceDiscovery | null>
}

interface IndexEntry {
  scope: SourceScope
  session: DiscoveredExternalSession
  read?: symbol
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

function enabledOf(config: Config): boolean {
  return preferenceOf(config.externalSources) !== 'off'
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

function stubsOf(nodes: readonly OrchestratorNode[]): Iterable<DiscoveredExternalSession> {
  return {
    *[Symbol.iterator]() {
      for (const { id, session } of nodes) {
        if (session.fidelity === 'metadata-only') yield { meta: session, ref: id }
      }
    },
  }
}

export class ExternalRegistry {
  private readonly adapters = new Map<ExternalSourceKind, Adapter>()
  private readonly scopes = new Map<ExternalSourceKind, SourceScope>()
  private readonly index = new Map<string, IndexEntry>()
  private readonly observations = new Map<string, CachedObservation>()
  private expiry: ReturnType<typeof setTimeout> | undefined
  private disposed = false
  private generation = 0
  private topology?: (ids: readonly string[]) => Promise<ExternalTopology | undefined>

  constructor(private readonly config: Config = {}) {}

  register(adapter: Adapter): void {
    if (this.disposed) return
    const source = 'harness' in adapter ? adapter.harness : adapter.orchestrator
    this.generation++
    this.adapters.set(source, adapter)
    this.scopes.delete(source)
    this.clearRefs(source)
    this.observations.clear()
  }

  setTopology(load: (ids: readonly string[]) => Promise<ExternalTopology | undefined>): void {
    this.topology = load
  }

  discoveryKey(): string | null {
    if (this.disposed || !enabledOf(this.config)) return null
    return JSON.stringify([this.generation, [...this.adapters.keys()].map(source => rootOf(this.config, source))])
  }

  async discoverAll(sources: ReadonlySet<ExternalSourceKind>) {
    const adapters = [...this.adapters].filter(([source]) => sources.has(source))
    const scans = await Promise.all(adapters.map(async ([source, adapter]) => {
      try {
        return await this.scanOf(this.scopeOf(source, adapter))
      } catch {
        return null
      }
    }))
    const harnesses: HarnessDiscovery[] = []
    let topology: OrchestratorSnapshot | undefined
    for (const scan of scans) {
      if (scan?.harness !== undefined) harnesses.push(scan.harness)
      if (scan?.topology !== undefined) topology = scan.topology
    }
    return { harnesses, topology, complete: scans.every(scan => scan !== null) }
  }

  sources(config = this.config): { enabled: boolean; sources: ExternalSourceSummary[] } {
    const enabled = enabledOf(config)
    const sources = Array.from(this.adapters, ([source, adapter]) => ({
      source, version: adapter.version, enabled, configuredRoot: rootOf(config, source) !== '',
    }))
    return { enabled, sources }
  }

  dispose(): void {
    this.disposed = true
    this.topology = undefined
    this.adapters.clear()
    this.scopes.clear()
    this.index.clear()
    this.observations.clear()
    clearTimeout(this.expiry)
    this.expiry = undefined
  }

  private current(scope: SourceScope): boolean {
    return this.scopes.get(scope.source) === scope && enabledOf(this.config) && rootOf(this.config, scope.source) === scope.root
  }

  private clearRefs(source: ExternalSourceKind): void {
    for (const [id, entry] of this.index) {
      if (entry.scope.source === source) this.index.delete(id)
    }
  }

  private scopeOf(source: ExternalSourceKind, adapter: Adapter): SourceScope {
    const root = rootOf(this.config, source)
    const previous = this.scopes.get(source)
    if (previous?.root === root) return previous
    this.clearRefs(source)
    const scope = { source, adapter, root, complete: false }
    this.scopes.set(source, scope)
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
    const { source, adapter, root } = scope
    let discovered: SourceDiscovery
    if ('harness' in adapter) {
      const sessions = (await adapter.discover({ root })).filter(session => parseExternalSessionId(session.meta.id)?.source === source)
      discovered = { sessions, harness: { sessions, adapter, root } }
    } else {
      const topology = await adapter.discoverTopology({ root })
      discovered = { sessions: stubsOf(topology.nodes), topology }
    }

    if (!this.current(scope)) return null
    this.clearRefs(source)
    let complete = true
    for (const session of discovered.sessions) {
      if (parseExternalSessionId(session.meta.id)?.source !== source) continue
      if (!this.remember({ scope, session })) complete = false
    }
    scope.complete = complete
    this.armExpiry()
    return discovered
  }

  private scanOf(scope: SourceScope): Promise<SourceDiscovery | null> {
    return scope.scan ??= this.discover(scope).finally(() => { scope.scan = undefined })
  }

  private indexed(scope: SourceScope, sessionId: string): IndexEntry | null | undefined {
    return this.index.get(sessionId) ?? (scope.complete ? null : undefined)
  }

  private async lookup(sessionId: string): Promise<IndexEntry | null> {
    const id = parseExternalSessionId(sessionId)
    if (id === null || !enabledOf(this.config)) return null
    const { source } = id
    const adapter = this.adapters.get(source)
    if (adapter === undefined) return null
    const scope = this.scopeOf(source, adapter)
    const hit = this.indexed(scope, sessionId)
    if (hit !== undefined) return hit
    const discovered = await this.scanOf(scope)
    if (discovered === null || !this.current(scope)) return null
    const cached = this.indexed(scope, sessionId)
    if (cached !== undefined) return cached
    for (const session of discovered.sessions) {
      if (session.meta.id !== sessionId) continue
      const entry = { scope, session }
      this.remember(entry)
      return entry
    }
    return null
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
      const topology = prepared === undefined ? await this.topology?.([sessionId]) : prepared ?? undefined
      const stub = topology?.stubs.get(sessionId)
      if (topology !== undefined && parsed.source === 'paseo' && stub === undefined) return null
      const adapter = this.adapters.get('paseo')
      const entry = stub !== undefined && adapter !== undefined
        ? { scope: this.scopeOf('paseo', adapter), session: stub }
        : await this.lookup(sessionId)
      const observation = await this.observeEntry(entry)
      if (observation === null || topology === undefined) return observation
      const overlay = topology.overlays.get(sessionId)
      const parentSession = overlay?.parentSession
      const decorated = parentSession === undefined ? observation : {
        ...observation, header: { ...observation.header, parentSession, origin: 'subagent' as const },
      }
      return appendDelegations(decorated, topology.delegationsOf(sessionId))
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
    const stamp = await adapter.stat(session)
    if (!this.current(scope)) return null
    if (stamp !== null) {
      const cached = this.cachedObservation(entry, stamp.revision)
      if (cached !== undefined) return cached
      const log = await adapter.readEvents(session)
      if (!this.current(scope)) return null
      if (log !== null) {
        const observation = observationOf(entry, log.events.map(nativeEventOf), log.revision)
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
      const value = await entry.scope.adapter.readContent(entry.session, { ...query, maxChars })
      return value === null || !this.current(entry.scope) ? null : clipContent(value, maxChars)
    } catch {
      return null
    }
  }
}
