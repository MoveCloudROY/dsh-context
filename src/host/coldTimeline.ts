import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { HeaderRecord } from '../shared/types'
import { historyBounds, type FoldBounds } from './config'
import { type ColdReadGate, makeColdReadGate } from './coldRead'
import { foldLog } from './detailShadow'
import { stateBytesOf, type TimelineState } from './foldState'
import { makeFoldCache } from './foldCache'
import { createContextHeadersDefinition, headerRecordsOf } from './headers'
import { asRecord } from './record'
import { leaseOf, observeOf, revisionOf, type ObserveProvider } from './postRoute'
import { serviceIdentityOf } from './serviceIdentity'

export interface ColdTimelineStateEntry {
  state: TimelineState
  headers: HeaderRecord[]
  header: Record<string, unknown> | undefined
}

export interface ColdTimelineStatesOptions {
  coldReads?: ColdReadGate
  idleSweepMs?: number
  resolve?: (name: string) => string | undefined
  observe?: ObserveProvider
}

export interface ColdTimelineStates {
  touch(): void
  stateOf(sessionId: string, options?: StateOptions): Promise<ColdTimelineStateEntry | null>
}

interface StateOptions {
  trustedOnly?: boolean
  fullHistory?: boolean
  signal?: AbortSignal
}

interface CachedEntry {
  persistence: unknown
  revision: string
  trusted: boolean
  fullHistory: boolean
  state: TimelineState
  headers: HeaderRecord[]
}

const STATE_CACHE_MAX = 4

const STATE_CACHE_BYTES = 64 * 1024 * 1024

function coldCursorOf(events: readonly unknown[]): string {
  for (let index = events.length - 1; index >= 0; index--) {
    const seq = asRecord(events[index])?.seq
    if (typeof seq === 'number' && Number.isFinite(seq)) return 'cold-seq:' + String(seq)
  }
  return 'cold-seq:-1'
}

function headersOfEvents(events: readonly unknown[], resolve?: (name: string) => string | undefined): HeaderRecord[] {
  const definition = createContextHeadersDefinition(resolve)
  let state = definition.init()
  for (const event of events) {
    if (event !== null && typeof event === 'object' && typeof (event as { type?: unknown }).type === 'string') {
      state = definition.apply(state, event as never)
    }
  }
  return headerRecordsOf(state, resolve)
}

export function createColdTimelineStates(ctx: Context, bounds: FoldBounds, options: ColdTimelineStatesOptions = {}): ColdTimelineStates {
  const coldReads = options.coldReads ?? makeColdReadGate()
  const observer = options.observe ?? observeOf
  const cache = makeFoldCache<CachedEntry>(ctx, {
    maxEntries: STATE_CACHE_MAX,
    maxBytes: STATE_CACHE_BYTES,
    bytesOf: entry => stateBytesOf(entry.state),
    idleMs: options.idleSweepMs,
  })
  return {
    touch(): void {
      cache.touch()
    },
    async stateOf(sessionId, readOptions: StateOptions = {}): Promise<ColdTimelineStateEntry | null> {
      const { trustedOnly = false, fullHistory = false, signal } = readOptions
      cache.touch()
      const observe = observer(ctx)
      if (observe === undefined) return null
      await observe.prepare?.(sessionId)
      const read = async (): Promise<ColdTimelineStateEntry | null> => {
        signal?.throwIfAborted()
        const observation = await observe(sessionId, { projectionMode: 'none', ...(signal === undefined ? {} : { signal }) })
        const release = leaseOf(observation)
        try {
          signal?.throwIfAborted()
          const persistence = serviceIdentityOf(ctx.get('sessionPersistence'))
          const events = asRecord(observation)?.events
          if (!Array.isArray(events)) return null
          const observedRevision = revisionOf(observation)
          const revision = observedRevision ?? coldCursorOf(events)
          const header = asRecord(asRecord(observation)?.header) ?? undefined
          const cacheKey = fullHistory ? `${sessionId}\0full` : sessionId
          const cached = cache.get(cacheKey, entry => entry.revision === revision
            && entry.persistence === persistence
            && entry.fullHistory === fullHistory
            && (!trustedOnly || entry.trusted))
          if (cached !== undefined) return { state: cached.state, headers: cached.headers, header }
          const foldBounds = fullHistory ? { ...historyBounds(bounds), maxCommands: Number.MAX_SAFE_INTEGER } : bounds
          const state = (await foldLog(events as SessionEvent[], foldBounds, signal === undefined ? undefined : () => signal.aborted)).state
          signal?.throwIfAborted()
          const headers = headersOfEvents(events, options.resolve)
          cache.set(cacheKey, { persistence, revision, fullHistory, trusted: observedRevision !== undefined, state, headers })
          return { state, headers, header }
        } finally {
          release()
        }
      }
      return await coldReads.admit(read) ?? null
    },
  }
}
