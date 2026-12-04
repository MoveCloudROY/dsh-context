import { createHash } from 'node:crypto'
import { readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate as yieldToLoop } from 'node:timers/promises'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { unrecordedOf } from '../../shared/categories'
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
import type { DiscoveredExternalSession } from './types'

const SHARDS = 64
const YIELD_EVENTS = 2_000
const SHARD_READERS = 8
const FOLD_VERSION = 2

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
  for (const [index, canonical] of log.events.entries()) {
    if (index > 0 && index % YIELD_EVENTS === 0) {
      await new Promise(resolve => setTimeout(resolve, 0))
      signal.throwIfAborted()
    }
    const event = nativeEventOf(scopeCatalog(canonical, session.meta.hostId))
    const { data, ...envelope } = event
    const value = asRecord(data)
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
    values: { contextTimeline: buildTimelineHead(timeline, true), contextActivity: { days: activity.days } },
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
  foldPending(this: void, coldReads: ColdReadGate, bounds: FoldBounds, publish: (session: HostSession) => void): Promise<void>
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
    const name = `shard-${String(index).padStart(2, '0')}.v1.json`
    if (candidates.size === 0 && (!prune || !existing.has(name))) continue
    work.push({ file: join(directory, name), candidates, pending: [], prune: [] })
  }
  const sessions: HostSession[] = []
  const refs: DiscoveredExternalSession[] = []
  let cursor = 0
  const nextShard = async (): Promise<void> => {
    while (cursor < work.length) {
      const job = work[cursor++]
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
        refs.push(candidate.session)
        sessions.push(baseSession(candidate, signature, saved))
      }
      if (prune) job.prune = [...shard.keys()].filter(id => !job.candidates.has(id))
      job.candidates.clear()
    }
  }
  await Promise.all(Array.from({ length: Math.min(work.length, SHARD_READERS) }, nextShard))
  return {
    sessions,
    refs,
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
          publish(baseSession(candidate, next.key, next.materialization))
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
