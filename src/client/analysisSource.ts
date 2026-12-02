import { useEffect, useState } from 'react'
import { ANALYSIS_VERSION, type AnalysisPart, type SessionAnalysisResponse } from '../shared/analysis'
import { ANALYSIS_ROUTE } from './apiRoutes'
import type { BoundedCache } from './boundedCache'
import { makeRetentionCache, registerRetentionCleanup, RETENTION } from './retention'
import { postRoute } from './route'
import { asRecord } from './wire'

type Parts = Required<SessionAnalysisResponse['parts']>

interface CachedSession {
  revision: string
  parts: Partial<Parts>
  expires: Partial<Record<AnalysisPart, number>>
}

interface ReadState<P extends AnalysisPart> {
  key: string
  data: Parts[P] | null
  error: boolean
}

const TTL = RETENTION.analysisParts.ttlMs
const collections = {
  cot: ['findings'],
  skills: ['rows', 'findings'],
  taskFlow: ['tasks', 'phases', 'transitions', 'findings'],
  delegation: ['branches', 'reviewLoops', 'findings'],
} as const satisfies Record<AnalysisPart, readonly string[]>

let cache: BoundedCache<string, CachedSession> | undefined

function storePart<P extends AnalysisPart>(id: string, part: P, revision: string, data: Parts[P]): void {
  if (cache === undefined) {
    cache = makeRetentionCache('analysisParts')
    registerRetentionCleanup(() => {
      cache?.dispose()
      cache = undefined
    })
  }
  const previous = cache.get(id)
  const current = previous?.revision === revision ? previous : { revision, parts: {}, expires: {} }
  current.parts[part] = data
  current.expires[part] = Date.now() + TTL
  cache.set(id, current)
}

function readPart<P extends AnalysisPart>(id: string, part: P, signal: AbortSignal) {
  return postRoute(ANALYSIS_ROUTE, { sessionId: id, parts: [part] }, (value) => {
    const wire = asRecord(value)
    if (wire?.version !== ANALYSIS_VERSION || wire.sessionId !== id) return null
    const data = asRecord(asRecord(wire.parts)?.[part])
    if (data === null || collections[part].some(key => !Array.isArray(data[key]))) return null
    if (part === 'cot' && !['plaintext', 'summary', 'none'].includes(data.cotFidelity as string)) return null
    return { data: data as unknown as Parts[P], revision: wire.revision }
  }, { signal, label: 'analysis' })
}

export function useAnalysisPart<P extends AnalysisPart>(sessionId: string, part: P, enabled: boolean) {
  const [retryState, setRetryState] = useState({ sessionId, part, count: 0 })
  if (retryState.sessionId !== sessionId || retryState.part !== part) setRetryState({ sessionId, part, count: 0 })
  const attempt = retryState.count
  const [state, setState] = useState<ReadState<P> | null>(null)
  const active = enabled && sessionId !== ''
  const key = JSON.stringify([sessionId, part, attempt, active])
  const current = active && state?.key === key ? state : null

  useEffect(() => {
    if (!active) {
      setState(null)
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout> | undefined
    const load = (): void => {
      void readPart(sessionId, part, signal).then((result) => {
        if (signal.aborted) return
        if (typeof result?.revision === 'string' && result.revision !== '') {
          storePart(sessionId, part, result.revision, result.data)
        } else {
          cache?.delete(sessionId)
        }
        setState({ key, data: result?.data ?? null, error: false })
        timer = setTimeout(load, TTL)
      }, () => {
        if (signal.aborted) return
        setState({ key, data: null, error: true })
      })
    }

    const cached = cache?.get(sessionId)
    const data = cached?.parts[part]
    const remaining = (cached?.expires[part] ?? 0) - Date.now()
    if (attempt === 0 && data !== undefined && remaining > 0) {
      setState({ key, data, error: false })
      timer = setTimeout(load, remaining)
    } else {
      load()
    }

    const stop = (): void => {
      controller.abort()
      clearTimeout(timer)
    }
    const unregister = registerRetentionCleanup(stop)
    return () => {
      unregister()
      stop()
    }
  }, [active, attempt, key, part, sessionId])

  const retry = (): void => { setRetryState({ sessionId, part, count: attempt + 1 }) }
  return { data: current?.data ?? null, loading: active && current === null, error: current?.error ?? false, retry }
}
