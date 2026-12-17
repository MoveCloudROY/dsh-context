import type { Context } from '@deepseek-ai/cordis'
import type { CachedSnapshotFace, ListRecordLike, SessionQueryFace, SnapshotProjectionsFace } from './faces'
import type { FoldBounds } from './config'
import { resolveBounds } from './config'
import { type ColdReadGate, makeColdReadGate } from './coldRead'
import { foldLog } from './detailShadow'
import { buildTimelineHead } from './foldWire'
import { withCost, type CostSource } from './cost'
import { failure, isRequestSessionId, leaseOf, mountPostRoute, observeOf, readBody, reply, type ObserveProvider, type ObserveSession } from './postRoute'
import { isExternalSessionId } from '../shared/external'
import { asRecord } from './record'
import type { OverviewCache } from './overviewCache'
import type { HostSession, SessionMaterialization } from './overviewCorpus'

export const HEADS_ROUTE = '/api/dsh-context/heads'

const MAX_HEAD_IDS = 64

const HEAD_KEYS = new Set<string>(['contextTimeline'])

interface PersistenceStatFace {
  stat?(id: string): Promise<unknown>
}

function wantedIdsOf(body: unknown): string[] {
  const data = asRecord(body)
  if (data === null || !Array.isArray(data.ids)) return []
  const ids: string[] = []
  const seen = new Set<string>()
  for (const entry of data.ids) {
    if (!isRequestSessionId(entry) || seen.has(entry)) continue
    seen.add(entry)
    ids.push(entry)
    if (ids.length >= MAX_HEAD_IDS) break
  }
  return ids
}

function blockOf(
  block: ReturnType<CachedSnapshotFace['cachedSnapshot']>,
): { head: unknown; asOfSeq?: number } | null {
  const served = asRecord(block?.values)
  const head = served?.contextTimeline
  if (head === undefined) return null
  const asOfSeq = typeof block?.asOfSeq === 'number' && Number.isSafeInteger(block.asOfSeq) ? block.asOfSeq : undefined
  return { head, ...(asOfSeq === undefined ? {} : { asOfSeq }) }
}

async function storedHeaderOf(stat: NonNullable<PersistenceStatFace['stat']>, id: string): Promise<unknown> {
  try {
    const snapshot = asRecord(await stat(id))
    return asRecord(snapshot?.header) ?? undefined
  } catch {
    return undefined
  }
}

export interface HeadsRouteOptions {
  bounds?: FoldBounds
  coldReads?: ColdReadGate
  cost?: CostSource
  cache?: OverviewCache
  observe?: ObserveProvider
  externalHead?: (id: string) => HostSession | undefined
  cachedExternalHeads?: (ids: ReadonlySet<string>) => Promise<ReadonlyMap<string, SessionMaterialization>>
}

function materializedHeadOf(
  materialization: SessionMaterialization | undefined,
  cost: CostSource | undefined,
): { head: unknown; asOfSeq?: number } | null {
  const head = asRecord(materialization?.values.contextTimeline)
  if (materialization === undefined || head === null) return null
  return { head: withCost(cost, head), asOfSeq: materialization.asOfSeq }
}

async function coldHeadOf(
  observe: ObserveSession | undefined,
  coldReads: ColdReadGate,
  bounds: FoldBounds,
  cost: CostSource | undefined,
  id: string,
  prepare: boolean,
): Promise<{ head: unknown; asOfSeq?: number } | null> {
  const read = observe
  if (read === undefined) return null
  if (prepare) await read.prepare?.(id)
  return await coldReads.admit(async () => {
    const observation = await read(id, { projectionMode: 'none' })
    const release = leaseOf(observation)
    try {
      const events = asRecord(observation)?.events
      if (!Array.isArray(events)) return null
      const folded = await foldLog(events, { ...bounds, headOnly: true })
      const head = withCost(cost, buildTimelineHead(folded.state, isExternalSessionId(id)))
      return { head, ...(folded.lastSeq >= 0 ? { asOfSeq: folded.lastSeq } : {}) }
    } finally {
      release()
    }
  }) ?? null
}

export function watchHeadsChannel(ctx: Context, options: HeadsRouteOptions = {}): void {
  const bounds = options.bounds ?? resolveBounds(undefined)
  const coldReads = options.coldReads ?? makeColdReadGate()
  const cost = options.cost
  mountPostRoute({
    ctx,
    deps: ['connection', 'sessionQuery', 'sessions', 'sessionProjectionCache', 'sessionProjections'],
    path: HEADS_ROUTE,
    label: 'dsh-context: heads route',
    handler: (c) => {
      const observe = (options.observe ?? observeOf)(c)
      const coldHead = (id: string, prepare = true) => coldHeadOf(observe, coldReads, bounds, cost, id, prepare).catch(() => null)
      const query = c.get('sessionQuery') as SessionQueryFace
      const cache = c.get('sessionProjectionCache') as CachedSnapshotFace
      const projections = c.get('sessionProjections') as SnapshotProjectionsFace
      const sessions = c.get('sessions') as { get(id: string): unknown }
      const persistence = asRecord(c.get('sessionPersistence')) as PersistenceStatFace | null
      const stat = persistence !== null && typeof persistence.stat === 'function'
        ? persistence.stat.bind(persistence)
        : undefined
      const listSessions = query.listSessions.bind(query)
      const snapshotOf = projections.snapshot.bind(projections)
      const cachedOf = cache.cachedSnapshot.bind(cache)
      const getSession = sessions.get.bind(sessions)

      return async (request: Request): Promise<Response> => {
        const read = await readBody(request)
        if (!read.ok) return read.response
        const ids = wantedIdsOf(read.body)
        if (ids.length === 0) return failure('dsh-context/bad-request', 'missing ids')
        try {
          let headers: Map<string, unknown> | undefined
          const headerOf = async (id: string): Promise<unknown> => {
            if (stat !== undefined) return await storedHeaderOf(stat, id)
            if (headers === undefined) {
              headers = new Map<string, unknown>()
              const records = await listSessions()
              for (const record of (Array.isArray(records) ? records : []) as (ListRecordLike | null)[]) {
                const header = asRecord(record?.header)
                if (typeof header?.id === 'string') headers.set(header.id, header)
              }
            }
            return headers.get(id)
          }
          const values: Record<string, { head: unknown; asOfSeq?: number }> = {}
          let materialized = new Map<string, HostSession>()
          let materializedStale = new Set<string>()
          if (options.cache !== undefined) {
            const nativeIds = new Set(ids.filter(id => !isExternalSessionId(id)))
            try {
              if (nativeIds.size > 0) {
                const loaded = await options.cache.load(nativeIds)
                materialized = loaded.sessions
                materializedStale = loaded.rebuild
              }
            } catch {}
          }
          const warmExternal = new Map<string, { head: unknown; asOfSeq?: number }>()
          const missingExternal = new Set<string>()
          for (const id of ids) {
            if (!isExternalSessionId(id)) continue
            const warm = materializedHeadOf(options.externalHead?.(id)?.materialization, cost)
            if (warm !== null) warmExternal.set(id, warm)
            else missingExternal.add(id)
          }
          let cachedExternal: ReadonlyMap<string, SessionMaterialization> = new Map()
          if (options.cachedExternalHeads !== undefined && missingExternal.size > 0) {
            try {
              cachedExternal = await options.cachedExternalHeads(missingExternal)
            } catch {}
          }
          for (const id of ids) {
            if (isExternalSessionId(id)) {
              const head = warmExternal.get(id)
                ?? materializedHeadOf(cachedExternal.get(id), cost)
                ?? await coldHead(id, ids.length === 1)
              if (head !== null) values[id] = head
              continue
            }
            let picked: { head: unknown; asOfSeq?: number } | null = null
            let session: unknown
            try {
              session = getSession(id)
            } catch {
              session = undefined
            }
            if (session !== undefined) {
              try {
                picked = blockOf(snapshotOf(session, HEAD_KEYS))
              } catch {
                picked = null
              }
            }
            if (picked === null) picked = materializedHeadOf(materialized.get(id)?.materialization, cost)
            if (picked === null && !materializedStale.has(id)) {
              const header = await headerOf(id)
              if (header !== undefined) {
                try {
                  picked = blockOf(cachedOf(header, HEAD_KEYS))
                } catch {
                  picked = null
                }
              }
            }
            if (picked === null) picked = await coldHead(id)
            if (picked !== null) values[id] = picked
          }
          return reply({ ok: true, value: values })
        } catch (err) {
          return failure('gateway/internal', err instanceof Error ? err.message : String(err))
        }
      }
    },
  })
}
