import type { Context } from '@deepseek-ai/cordis'
import { ANALYSIS_PARTS, ANALYSIS_VERSION, type AnalysisPart, type SessionAnalysisResponse } from '../../shared/analysis'
import { parseExternalSessionId, type ExternalSourceKind } from '../../shared/external'
import { type ColdReadGate, makeColdReadGate } from '../coldRead'
import type { ExternalTopology } from '../external/topology'
import { makeFoldCache, type FoldCache } from '../foldCache'
import { failure, isRequestSessionId, leaseOf, mountPostRoute, observeOf, readBody, reply, revisionOf, type ObserveSession } from '../postRoute'
import { asRecord } from '../record'
import { serviceIdentityOf } from '../serviceIdentity'
import { analyzeCot } from './cot'
import { analyzeDelegation } from './delegation'
import { analyzeSemantics } from './semantics'
import { watchSemanticAiChannel } from './semanticAi'
import { analyzeSkills } from './skills'
import { analyzeTaskFlow } from './taskFlow'

export const ANALYSIS_ROUTE = '/api/dsh-context/analysis'

const MAX_CHILDREN = 64
const CHILD_READ_CONCURRENCY = 8
const MAX_CACHE_BYTES = 32 * 1024 * 1024
const LARGE_LOG_EVENTS = 2000
const READ_OPTIONS = { projectionMode: 'none' } as const

type Parts = SessionAnalysisResponse['parts']

interface CachedAnalysis {
  revision: string
  persistence: unknown
  parts: Parts
  delegationKey?: string
  bytes: number
}

interface AnalysisObservation {
  events: readonly unknown[]
  inheritedEventCount: number
}

interface AnalysisRouteOptions {
  coldReads?: ColdReadGate
  idleSweepMs?: number
  observe?: (ctx: Context, topology: ExternalTopology | null) => ObserveSession | undefined
  prepare?: (sessionId: string) => Promise<ExternalTopology | undefined>
}

function partsOf(value: unknown): readonly AnalysisPart[] | null {
  if (value === undefined) return ANALYSIS_PARTS
  if (!Array.isArray(value) || value.length === 0) return null
  const parts = new Set<AnalysisPart>()
  for (const part of value as AnalysisPart[]) {
    if (!ANALYSIS_PARTS.includes(part)) return null
    parts.add(part)
  }
  return [...parts]
}

function analysisObservationOf(value: unknown): AnalysisObservation | null {
  const record = asRecord(value)
  const events = record?.events
  if (!Array.isArray(events)) return null
  const inherited = record?.inheritedEventCount
  const inheritedEventCount = typeof inherited === 'number' && Number.isSafeInteger(inherited) ? Math.max(0, inherited) : 0
  return { events, inheritedEventCount }
}

function childIdsOf(parent: AnalysisObservation, sessionId: string): { ids: Set<string>; total: number } {
  const all = new Set<string>()
  const ids = new Set<string>()
  const { events, inheritedEventCount } = parent
  for (let i = inheritedEventCount; i < events.length; i++) {
    const event = asRecord(events[i])
    if (event?.type !== 'subagent/catalog') continue
    const id = asRecord(event.data)?.childId
    if (!isRequestSessionId(id) || id === sessionId) continue
    all.add(id)
    if (ids.size < MAX_CHILDREN) ids.add(id)
  }
  return { ids, total: all.size }
}

async function withChildren(
  observe: ObserveSession,
  ids: ReadonlySet<string>,
  run: (children: ReadonlyMap<string, AnalysisObservation>, key: string | undefined) => Promise<void>,
): Promise<void> {
  const children = new Map<string, AnalysisObservation>()
  const revisions: [string, string][] = []
  const releases: (() => void)[] = []
  const ordered = [...ids]
  try {
    for (let i = 0; i < ordered.length; i += CHILD_READ_CONCURRENCY) {
      const batch = ordered.slice(i, i + CHILD_READ_CONCURRENCY)
      const results = await Promise.all(batch.map(async (id) => {
        try {
          const observed = await observe(id, READ_OPTIONS)
          const release = leaseOf(observed)
          const child = analysisObservationOf(observed)
          return { id, release, child, revision: child === null ? undefined : revisionOf(observed) }
        } catch {
          return null
        }
      }))
      for (const item of results) {
        if (item === null) continue
        releases.push(item.release)
        if (item.child === null) continue
        children.set(item.id, item.child)
        if (item.revision !== undefined) revisions.push([item.id, item.revision])
      }
    }
    await run(children, revisions.length === ids.size ? JSON.stringify(revisions) : undefined)
  } finally {
    for (const release of releases) {
      try {
        release()
      } catch {
        continue
      }
    }
  }
}

function cotOptionsOf(source: ExternalSourceKind | undefined): Parameters<typeof analyzeCot>[1] {
  if (source === 'codex') return { cotFidelity: 'summary' }
  if (source === 'paseo') return { cotFidelity: 'none' }
  return undefined
}

async function analyzeSession(
  observe: ObserveSession,
  sessionId: string,
  requested: readonly AnalysisPart[],
  cache: FoldCache<CachedAnalysis>,
  persistence: unknown,
): Promise<SessionAnalysisResponse | null> {
  const observed = await observe(sessionId, READ_OPTIONS)
  const release = leaseOf(observed)
  try {
    const parent = analysisObservationOf(observed)
    if (parent === null) return null
    const { events, inheritedEventCount } = parent
    const requestedId = parseExternalSessionId(sessionId)
    const hostId = requestedId?.hostId
    let source = requestedId?.source
    if (source === 'paseo' && hostId !== undefined) {
      const resolved = parseExternalSessionId(asRecord(asRecord(observed)?.header)?.id)
      if (resolved?.hostId === hostId) source = resolved.source
    }
    const revision = revisionOf(observed)
    const cached = cache.get(sessionId, entry => entry.revision === revision && entry.persistence === persistence)
    const additions: Parts = {}
    const parts: Parts = {}
    let delegationKey = cached?.delegationKey
    let durable = revision !== undefined
    let computed = false
    async function serve<P extends AnalysisPart>(part: P, key: string | undefined, analyze: () => Required<Parts>[P]): Promise<void> {
      const previous = cached?.parts[part]
      if (key !== undefined && previous !== undefined && (part !== 'delegation' || key === delegationKey)) {
        parts[part] = previous
        return
      }
      if (computed && events.length > LARGE_LOG_EVENTS) await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
      const result = analyze()
      computed = true
      parts[part] = result
      if (key === undefined) {
        durable = false
        return
      }
      additions[part] = result
      if (part === 'delegation') delegationKey = key
    }
    for (const part of requested) {
      switch (part) {
        case 'cot': await serve(part, revision, () => analyzeCot(events, cotOptionsOf(source))); break
        case 'semantics': await serve(part, revision, () => analyzeSemantics(events)); break
        case 'skills': await serve(part, revision, () => analyzeSkills(events as Parameters<typeof analyzeSkills>[0])); break
        case 'taskFlow': await serve(part, revision, () => analyzeTaskFlow(events)); break
        case 'delegation': {
          const discovered = childIdsOf(parent, sessionId)
          await withChildren(observe, discovered.ids, (children, key) => serve(
            part, revision === undefined ? undefined : key, () => {
              const res = analyzeDelegation(events, {
                children, inheritedEventCount, ...(hostId === undefined ? {} : { hostId }),
              })
              if (discovered.total > 0) {
                res.analyzedChildCount = children.size
                res.totalChildCount = discovered.total
              }
              return res
            },
          ))
          break
        }
      }
    }
    if (revision !== undefined && Object.keys(additions).length !== 0) {
      const stored = { ...cached?.parts, ...additions }
      const bytes = JSON.stringify([sessionId, revision, delegationKey ?? null, stored]).length * 2
      if (bytes <= MAX_CACHE_BYTES) {
        cache.set(sessionId, { revision, persistence, parts: stored, bytes, ...(delegationKey === undefined ? {} : { delegationKey }) })
        cache.touch()
      }
    }
    return { version: ANALYSIS_VERSION, sessionId, parts, ...(durable && revision !== undefined ? { revision } : {}) }
  } finally {
    release()
  }
}

export function watchAnalysisChannel(ctx: Context, options: AnalysisRouteOptions = {}): void {
  const coldReads = options.coldReads ?? makeColdReadGate()
  const observer = options.observe ?? observeOf
  const cache = makeFoldCache<CachedAnalysis>(ctx, {
    maxEntries: 8,
    maxBytes: MAX_CACHE_BYTES,
    bytesOf: entry => entry.bytes,
    ...(options.idleSweepMs === undefined ? {} : { idleMs: options.idleSweepMs }),
  })
  mountPostRoute({
    ctx,
    deps: ['connection'],
    path: ANALYSIS_ROUTE,
    label: 'dsh-context: analysis route',
    handler: c => async (request) => {
      const read = await readBody(request)
      if (!read.ok) return read.response
      const body = asRecord(read.body)
      const sessionId = body?.sessionId
      if (!isRequestSessionId(sessionId)) return failure('dsh-context/bad-request', 'missing or invalid sessionId')
      const parts = partsOf(body?.parts)
      if (parts === null) return failure('dsh-context/bad-request', 'invalid analysis parts')
      cache.touch()
      try {
        const topology = await options.prepare?.(sessionId)
        const observe = observer(c, topology ?? null)
        if (observe === undefined) return reply({ ok: true, value: null })
        const persistence = serviceIdentityOf(c.get('sessionPersistence')) ?? null
        const result = await coldReads.admit(() => analyzeSession(observe, sessionId, parts, cache, persistence))
        return reply({ ok: true, value: result ?? null })
      } catch (error) {
        return failure('gateway/internal', error instanceof Error ? error.message : String(error))
      }
    },
  })
  watchSemanticAiChannel(ctx, options)
}
