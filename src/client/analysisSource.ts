import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ANALYSIS_PARTS, ANALYSIS_VERSION,
  type AnalysisPart, type SemanticAiResponse, type SessionAnalysisResponse,
} from '../shared/analysis'
import { ANALYSIS_ROUTE, ANALYSIS_SEMANTIC_ROUTE } from './apiRoutes'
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

interface ReadState<T> {
  key: string
  value: T | null
  error: boolean
}

interface ReadResult<T> {
  value: T
  revision: unknown
}

interface CacheHit<T> {
  value: T
  expiresAt: number
}

interface ReadHooks<T> {
  read: (signal: AbortSignal) => Promise<ReadResult<T> | null>
  store: (revision: string, value: T) => void
  cachedHit: () => CacheHit<T> | null
}

const TTL = RETENTION.analysisParts.ttlMs
export const ANALYSIS_LIVE_REFRESH_MS = 60_000
const collections = {
  cot: ['findings'],
  semantics: ['interactions', 'steps'],
  skills: ['rows', 'findings'],
  taskFlow: ['tasks', 'phases', 'transitions', 'findings'],
  delegation: ['branches', 'reviewLoops', 'findings'],
} as const satisfies Record<AnalysisPart, readonly string[]>

const SEMANTIC_STATUSES = new Set(['ok', 'no-model', 'parse-failed', 'llm-error'])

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

function validatePart<P extends AnalysisPart>(part: P, raw: unknown): Parts[P] | null {
  const data = asRecord(raw)
  if (data === null || collections[part].some(key => !Array.isArray(data[key]))) return null
  if (part === 'cot' && !['plaintext', 'summary', 'none'].includes(data.cotFidelity as string)) return null
  return data as unknown as Parts[P]
}

function readPart<P extends AnalysisPart>(id: string, part: P, signal: AbortSignal): Promise<ReadResult<Parts[P]> | null> {
  return postRoute(ANALYSIS_ROUTE, { sessionId: id, parts: [part] }, (value) => {
    const wire = asRecord(value)
    if (wire?.version !== ANALYSIS_VERSION || wire.sessionId !== id) return null
    const data = validatePart(part, asRecord(wire.parts)?.[part])
    if (data === null) return null
    return { value: data, revision: wire.revision }
  }, { signal, label: 'analysis' })
}

function readBundle(id: string, requested: readonly AnalysisPart[], signal: AbortSignal): Promise<ReadResult<Partial<Parts>> | null> {
  return postRoute(ANALYSIS_ROUTE, { sessionId: id, parts: requested }, (value) => {
    const wire = asRecord(value)
    if (wire?.version !== ANALYSIS_VERSION || wire.sessionId !== id) return null
    const rawParts = asRecord(wire.parts)
    if (rawParts === null) return null
    const parts: Partial<Parts> = {}
    let validCount = 0
    for (const part of requested) {
      if (rawParts[part] === undefined) continue
      const validated = validatePart(part, rawParts[part])
      if (validated === null) continue
      parts[part] = validated as never
      validCount++
    }
    if (validCount === 0) return null
    return { value: parts, revision: wire.revision }
  }, { signal, label: 'analysis' })
}

function useAnalysisRead<T>(sessionId: string, scope: string, enabled: boolean, hooks: ReadHooks<T>) {
  const [retryState, setRetryState] = useState({ sessionId, scope, count: 0 })
  if (retryState.sessionId !== sessionId || retryState.scope !== scope) setRetryState({ sessionId, scope, count: 0 })
  const attempt = retryState.count
  const [state, setState] = useState<ReadState<T> | null>(null)
  const active = enabled && sessionId !== ''
  const key = JSON.stringify([sessionId, scope, attempt, active])
  const current = active && state?.key === key ? state : null
  const hooksRef = useRef(hooks)
  hooksRef.current = hooks

  useEffect(() => {
    if (!active) {
      setState(null)
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout> | undefined
    let expiresAt: number | undefined
    let livePending = false
    const clear = (): void => {
      clearTimeout(timer)
      timer = undefined
    }
    const scheduleLive = (): void => {
      clear()
      timer = setTimeout(() => {
        timer = undefined
        if (document.visibilityState === 'visible') load()
        else livePending = true
      }, ANALYSIS_LIVE_REFRESH_MS)
    }
    const load = (): void => {
      livePending = false
      expiresAt = undefined
      clear()
      void hooksRef.current.read(signal).then((result) => {
        if (signal.aborted) return
        if (result !== null && typeof result.revision === 'string' && result.revision !== '') {
          hooksRef.current.store(result.revision, result.value)
          expiresAt = Date.now() + TTL
        } else {
          cache?.delete(sessionId)
          if (result !== null) scheduleLive()
        }
        setState({ key, value: result === null ? null : result.value, error: false })
      }, () => {
        if (signal.aborted) return
        setState({ key, value: null, error: true })
      })
    }
    const onVisibility = (): void => {
      if (document.visibilityState !== 'visible') return
      if (livePending || (expiresAt !== undefined && Date.now() >= expiresAt)) load()
    }
    document.addEventListener('visibilitychange', onVisibility)

    const hit = attempt === 0 ? hooksRef.current.cachedHit() : null
    if (hit !== null) {
      expiresAt = hit.expiresAt
      setState({ key, value: hit.value, error: false })
    } else {
      load()
    }

    const stop = (): void => {
      controller.abort()
      clear()
      document.removeEventListener('visibilitychange', onVisibility)
    }
    const unregister = registerRetentionCleanup(stop)
    return () => {
      unregister()
      stop()
    }
  }, [active, attempt, key, sessionId])

  const retry = (): void => { setRetryState({ sessionId, scope, count: attempt + 1 }) }
  return { value: current?.value ?? null, loading: active && current === null, error: current?.error ?? false, retry }
}

export function useAnalysisPart<P extends AnalysisPart>(sessionId: string, part: P, enabled: boolean) {
  const { value, loading, error, retry } = useAnalysisRead<Parts[P]>(sessionId, part, enabled, {
    read: signal => readPart(sessionId, part, signal),
    store: (revision, data) => { storePart(sessionId, part, revision, data) },
    cachedHit: () => {
      const cached = cache?.get(sessionId)
      const data = cached?.parts[part]
      const expiresAt = cached?.expires[part] ?? 0
      return data !== undefined && expiresAt > Date.now() ? { value: data, expiresAt } : null
    },
  })
  return { data: value, loading, error, retry }
}

export function useAnalysisBundle(sessionId: string, enabled: boolean, requested: readonly AnalysisPart[] = ANALYSIS_PARTS) {
  const partKey = requested.join(',')
  const { value, loading, error, retry } = useAnalysisRead<Partial<Parts>>(sessionId, partKey, enabled, {
    read: signal => readBundle(sessionId, requested, signal),
    store: (revision, parts) => {
      for (const part of requested) {
        const val = parts[part]
        if (val !== undefined) storePart(sessionId, part, revision, val as never)
      }
    },
    cachedHit: () => {
      const cached = cache?.get(sessionId)
      if (cached === undefined) return null
      const now = Date.now()
      let minExpires = Infinity
      for (const part of requested) {
        const exp = cached.expires[part] ?? 0
        if (exp <= now) return null
        if (exp < minExpires) minExpires = exp
      }
      return { value: { ...cached.parts }, expiresAt: minExpires }
    },
  })
  return { parts: value, loading, error, retry }
}

export function requestSemanticAi(
  sessionId: string,
  prompt: string,
  signal: AbortSignal,
  force = false,
): Promise<SemanticAiResponse | null> {
  return postRoute(ANALYSIS_SEMANTIC_ROUTE, { sessionId, prompt, ...(force ? { force: true } : {}) }, (value) => {
    const wire = asRecord(value)
    if (wire === null || wire.sessionId !== sessionId) return null
    if (typeof wire.status !== 'string' || !SEMANTIC_STATUSES.has(wire.status)) return null
    if (!Array.isArray(wire.categories) || !Array.isArray(wire.interactions) || !Array.isArray(wire.steps)) return null
    return wire as unknown as SemanticAiResponse
  }, { signal, label: 'analysis-semantic' })
}

export function useSemanticAi(sessionId: string) {
  const [data, setData] = useState<SemanticAiResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const controllerRef = useRef<AbortController | null>(null)

  useEffect(() => {
    controllerRef.current?.abort()
    controllerRef.current = null
    setData(null)
    setLoading(false)
    setError(false)
    return () => {
      controllerRef.current?.abort()
      controllerRef.current = null
    }
  }, [sessionId])

  const run = useCallback((prompt: string, force = false): void => {
    const trimmed = prompt.trim()
    if (sessionId === '' || trimmed === '') return
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    setLoading(true)
    setError(false)
    void requestSemanticAi(sessionId, trimmed, controller.signal, force).then((result) => {
      if (controller.signal.aborted) return
      if (result === null) {
        setError(true)
        setLoading(false)
        return
      }
      setData(result)
      setLoading(false)
    }, () => {
      if (controller.signal.aborted) return
      setError(true)
      setLoading(false)
    })
  }, [sessionId])

  const clear = useCallback((): void => {
    controllerRef.current?.abort()
    controllerRef.current = null
    setData(null)
    setLoading(false)
    setError(false)
  }, [])

  return { data, loading, error, run, clear }
}
