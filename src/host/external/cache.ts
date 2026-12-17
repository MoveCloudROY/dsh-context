import { createHash } from 'node:crypto'
import { readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate as yieldToLoop } from 'node:timers/promises'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { unrecordedOf } from '../../shared/categories'
import { stringOf } from '../../shared/decode'
import { isExternalSessionId } from '../../shared/external'
import { applyActivity, type ActivityState } from '../activity'
import type { ColdReadGate } from '../coldRead'
import type { FoldBounds } from '../config'
import { applyTimeline, buildTimelineHead, createTimelineState } from '../fold'
import type { OverviewFoldVersions } from '../overviewCache'
import {
  headerFactsOf,
  hostSessionFromMaterialization,
  hostSessionOf,
  parseSessionMaterialization,
  type HostSession,
  type SessionMaterialization,
} from '../overviewCorpus'
import { asRecord } from '../record'
import { NODE_FILE_IO, storagePathOf } from '../storage'
import { nativeEventOf } from './events'
import type { HarnessDiscovery } from './registry'
import { adapterSession, hostFieldsOf, scopeCatalog } from './remoteScope'
import type { DiscoveredCatalogEdge } from './topology'
import type { DiscoveredExternalSession } from './types'

const SHARDS = 64
const YIELD_EVENTS = 2_000
const SHARD_READERS = 8
const FOLD_VERSION = 3
const CATALOG_EDGE_LIMIT = 256

interface CacheRecord {
  key: string
  materialization: SessionMaterialization
}

interface Candidate extends Omit<HarnessDiscovery, 'sessions'> {
  session: DiscoveredExternalSession
}

function shardOf(id: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < id.length; index++) hash = Math.imul(hash ^ id.charCodeAt(index), 0x01000193)
  return hash & (SHARDS - 1)
}

async function readShard(file: string): Promise<Map<string, unknown>> {
  try {
    return new Map(Object.entries(asRecord(JSON.parse(await NODE_FILE_IO.read(file))) ?? {}))
  } catch {
    return new Map()
  }
}

function keyOf({ adapter, root, session }: Candidate, revision: string, versions: OverviewFoldVersions): string {
  return createHash('sha256')
    .update(JSON.stringify([
      revision, adapter.version, versions, root, session.ref, session.meta.createdAt, session.meta.inheritedEventCount ?? 0, FOLD_VERSION,
      ...(session.meta.hostId === undefined ? [] : [session.meta.hostId]),
    ]))
    .digest('hex')
}

function baseSession({ session, adapter }: Candidate, signature: string, saved?: SessionMaterialization): HostSession {
  const { meta } = session
  const facts = headerFactsOf({ ...meta }) as SessionMaterialization['facts']
  const title = meta.title === undefined ? {} : { title: meta.title }
  let built: HostSession
  if (saved === undefined) built = hostSessionOf(meta.id, facts, signature, title)
  else {
    const { title: _title, ...values } = saved.values
    built = hostSessionFromMaterialization({ ...saved, facts, signature, values: { ...values, ...title } })
  }
  return {
    ...built,
    updatedAt: meta.updatedAt,
    source: adapter.harness,
    fidelity: meta.fidelity,
    cotFidelity: meta.cotFidelity,
    ...hostFieldsOf(meta),
  }
}

interface StoredCatalogEdge {
  childId: string
  dispatchedAt?: number
  label?: string
  provider?: string
  model?: string
}

function storedCatalogEdgeOf(value: unknown): StoredCatalogEdge | undefined {
  const rec = asRecord(value)
  const childId = stringOf(rec?.childId)
  if (childId === undefined || !isExternalSessionId(childId)) return undefined
  const rawDispatched = rec?.dispatchedAt ?? rec?.childCreatedAt
  const dispatchedAt = typeof rawDispatched === 'number' && Number.isFinite(rawDispatched) ? rawDispatched : undefined
  const label = stringOf(rec?.label) ?? stringOf(rec?.name)
  const provider = stringOf(rec?.provider)
  const model = stringOf(rec?.model)
  return {
    childId,
    ...(dispatchedAt === undefined ? {} : { dispatchedAt }),
    ...(label === undefined ? {} : { label }),
    ...(provider === undefined ? {} : { provider }),
    ...(model === undefined ? {} : { model }),
  }
}

function storedCatalogOf(value: unknown): StoredCatalogEdge[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: StoredCatalogEdge[] = []
  const seen = new Set<string>()
  for (const item of value) {
    const edge = storedCatalogEdgeOf(item)
    if (edge === undefined || seen.has(edge.childId)) continue
    seen.add(edge.childId)
    out.push(edge)
    if (out.length >= CATALOG_EDGE_LIMIT) break
  }
  return out.length === 0 ? undefined : out
}

function catalogEdgesOf(parentId: string, materialization: SessionMaterialization | undefined): DiscoveredCatalogEdge[] {
  const stored = storedCatalogOf(materialization?.values.subagentCatalog)
  if (stored === undefined) return []
  return stored.map(edge => ({ parentId, ...edge }))
}

function parseExternalMaterialization(value: unknown): SessionMaterialization | undefined {
  const row = asRecord(value)
  const values = asRecord(row?.values)
  const head = asRecord(values?.contextTimeline)
  if (head === null) return undefined
  const { unrecorded, ...contextTimeline } = head
  const materialization = parseSessionMaterialization({ ...row, values: { ...values, contextTimeline } })
  const categories = unrecordedOf(unrecorded)
  if (materialization !== undefined && categories !== undefined) {
    materialization.values.contextTimeline = { ...asRecord(materialization.values.contextTimeline), unrecorded: categories }
  }
  const catalog = storedCatalogOf(values?.subagentCatalog)
  if (materialization !== undefined && catalog !== undefined) {
    materialization.values.subagentCatalog = catalog
  }
  return materialization
}

async function fold(
  candidate: Candidate,
  bounds: FoldBounds,
  versions: OverviewFoldVersions,
  signal: AbortSignal,
): Promise<CacheRecord | null> {
  signal.throwIfAborted()
  const { adapter, session } = candidate
  const log = await adapter.readEvents(adapterSession(session), { signal })
  signal.throwIfAborted()
  if (log === null) return null
  let timeline = createTimelineState()
  let activity: ActivityState = { days: {} }
  let lastSeq = -1
  const catalog: StoredCatalogEdge[] = []
  const seenCatalog = new Set<string>()
  for (const [index, canonical] of log.events.entries()) {
    if (index > 0 && index % YIELD_EVENTS === 0) {
      await new Promise(resolve => setTimeout(resolve, 0))
      signal.throwIfAborted()
    }
    const event = nativeEventOf(scopeCatalog(canonical, session.meta.hostId))
    const { data, ...envelope } = event
    const value = asRecord(data)
    if (event.type === 'subagent/catalog' && catalog.length < CATALOG_EDGE_LIMIT) {
      const edge = storedCatalogEdgeOf(value)
      if (edge !== undefined && !seenCatalog.has(edge.childId)) {
        seenCatalog.add(edge.childId)
        catalog.push(edge)
      }
    }
    timeline = applyTimeline(timeline, value === null ? envelope : { ...envelope, data: value }, bounds)
    activity = applyActivity(activity, event as SessionEvent)
    lastSeq = event.seq
  }
  const key = keyOf(candidate, log.revision, versions)
  const { meta } = session
  const materialization = parseExternalMaterialization({
    facts: { id: meta.id, createdAt: meta.createdAt },
    signature: key,
    asOfSeq: lastSeq,
    values: {
      contextTimeline: buildTimelineHead(timeline, true),
      contextActivity: { days: activity.days },
      ...(catalog.length === 0 ? {} : { subagentCatalog: catalog }),
    },
  })
  return materialization === undefined ? null : { key, materialization }
}

interface ShardWork {
  file: string
  candidates: Map<string, Candidate>
  pending: Candidate[]
  prune: string[]
}

interface CacheLoad {
  sessions: HostSession[]
  refs: DiscoveredExternalSession[]
  catalogEdges: DiscoveredCatalogEdge[]
  foldPending(
    this: void,
    coldReads: ColdReadGate,
    bounds: FoldBounds,
    publish: (session: HostSession, edges: readonly DiscoveredCatalogEdge[]) => void,
  ): Promise<void>
}

function shardName(index: number): string {
  return `shard-${String(index).padStart(2, '0')}.v1.json`
}

async function runShards<T>(items: readonly T[], visit: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0
  const next = async (): Promise<void> => {
    while (cursor < items.length) await visit(items[cursor++])
  }
  await Promise.all(Array.from({ length: Math.min(items.length, SHARD_READERS) }, next))
}

export async function loadCachedExternalHeads(
  ids: ReadonlySet<string>,
): Promise<Map<string, SessionMaterialization>> {
  const byShard = new Map<number, string[]>()
  for (const id of ids) {
    if (!isExternalSessionId(id)) continue
    const shard = shardOf(id)
    const bucket = byShard.get(shard)
    if (bucket === undefined) byShard.set(shard, [id])
    else bucket.push(id)
  }
  if (byShard.size === 0) return new Map()
  const directory = storagePathOf('external-cache')
  const out = new Map<string, SessionMaterialization>()
  await runShards([...byShard.entries()], async ([index, wanted]) => {
    const shard = await readShard(join(directory, shardName(index)))
    for (const id of wanted) {
      const materialization = parseExternalMaterialization(asRecord(shard.get(id))?.materialization)
      if (materialization?.facts.id === id) out.set(id, materialization)
    }
  })
  return out
}

export async function loadCachedCatalogEdges(): Promise<DiscoveredCatalogEdge[]> {
  const directory = storagePathOf('external-cache')
  const files = (await readdir(directory).catch(() => [])).filter(name => /^shard-\d{2}\.v1\.json$/u.test(name))
  if (files.length === 0) return []
  const edges: DiscoveredCatalogEdge[] = []
  await runShards(files, async (file) => {
    const shard = await readShard(join(directory, file))
    for (const [id, raw] of shard) {
      const materialization = asRecord(asRecord(raw)?.materialization)
      if (asRecord(materialization?.facts)?.id !== id) continue
      const stored = storedCatalogOf(asRecord(materialization?.values)?.subagentCatalog)
      if (stored !== undefined) for (const edge of stored) edges.push({ parentId: id, ...edge })
    }
  })
  return edges
}

export async function loadExternalSessions(
  harnesses: readonly HarnessDiscovery[],
  prune: boolean,
  versions: OverviewFoldVersions,
  signal: AbortSignal,
): Promise<CacheLoad> {
  const shards = Array.from({ length: SHARDS }, () => new Map<string, Candidate>())
  for (const { adapter, root, sessions } of harnesses) {
    for (const session of sessions) {
      const id = session.meta.id
      shards[shardOf(id)].set(id, { adapter, root, session })
    }
  }
  const directory = storagePathOf('external-cache')
  const existing = new Set(await readdir(directory).catch(() => []))
  const work: ShardWork[] = []
  for (const [index, candidates] of shards.entries()) {
    const name = shardName(index)
    if (candidates.size === 0 && (!prune || !existing.has(name))) continue
    work.push({ file: join(directory, name), candidates, pending: [], prune: [] })
  }
  const sessions: HostSession[] = []
  const refs: DiscoveredExternalSession[] = []
  const catalogEdges: DiscoveredCatalogEdge[] = []
  await runShards(work, async (job) => {
    signal.throwIfAborted()
    const shard = await readShard(job.file)
    for (const [id, candidate] of job.candidates) {
      signal.throwIfAborted()
      let saved: SessionMaterialization | undefined
      let signature = ''
      try {
        const stamp = await candidate.adapter.stat(adapterSession(candidate.session))
        if (stamp === null) {
          job.candidates.delete(id)
          continue
        }
        const key = keyOf(candidate, stamp.revision, versions)
        const old = asRecord(shard.get(id))
        const materialization = old?.key === key ? parseExternalMaterialization(old.materialization) : undefined
        if (materialization?.facts.id === id) {
          saved = materialization
          signature = key
        }
      } catch {
        signal.throwIfAborted()
      }
      if (saved === undefined) job.pending.push(candidate)
      else for (const edge of catalogEdgesOf(id, saved)) catalogEdges.push(edge)
      refs.push(candidate.session)
      sessions.push(baseSession(candidate, signature, saved))
    }
    if (prune) job.prune = [...shard.keys()].filter(id => !job.candidates.has(id))
    job.candidates.clear()
  })
  return {
    sessions,
    refs,
    catalogEdges,
    async foldPending(coldReads, bounds, publish) {
      for (const { file, pending, prune: removed } of work) {
        if (pending.length === 0 && removed.length === 0) continue
        signal.throwIfAborted()
        const shard = await readShard(file)
        let changed = false
        for (const id of removed) {
          if (shard.delete(id)) changed = true
        }
        for (const candidate of pending) {
          await yieldToLoop()
          signal.throwIfAborted()
          let next: CacheRecord | null | undefined
          try {
            next = await coldReads.admit(() => fold(candidate, bounds, versions, signal), { priority: 'background' })
          } catch {
            signal.throwIfAborted()
          }
          signal.throwIfAborted()
          if (next == null) continue
          shard.set(candidate.session.meta.id, next)
          changed = true
          publish(baseSession(candidate, next.key, next.materialization), catalogEdgesOf(candidate.session.meta.id, next.materialization))
        }
        if (!changed) continue
        signal.throwIfAborted()
        const write = shard.size === 0
          ? unlink(file)
          : NODE_FILE_IO.write(file, JSON.stringify(Object.fromEntries(shard)))
        await write.catch(() => {})
      }
    },
  }
}
