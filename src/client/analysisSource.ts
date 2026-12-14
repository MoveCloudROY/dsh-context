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

interface ReadState<P extends AnalysisPart> {
  key: string
  data: Parts[P] | null
  error: boolean
}

interface BundleState {
  key: string
  parts: Partial<Parts> | null
  error: boolean
}

const TTL = RETENTION.analysisParts.ttlMs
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

function readPart<P extends AnalysisPart>(id: string, part: P, signal: AbortSignal) {
  return postRoute(ANALYSIS_ROUTE, { sessionId: id, parts: [part] }, (value) => {
    const wire = asRecord(value)
    if (wire?.version !== ANALYSIS_VERSION || wire.sessionId !== id) return null
    const data = validatePart(part, asRecord(wire.parts)?.[part])
    if (data === null) return null
    return { data, revision: wire.revision }
  }, { signal, label: 'analysis' })
}

function readBundle(id: string, requested: readonly AnalysisPart[], signal: AbortSignal) {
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
    return { parts, revision: wire.revision }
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

export function useAnalysisBundle(sessionId: string, enabled: boolean, requested: readonly AnalysisPart[] = ANALYSIS_PARTS) {
  const partKey = requested.join(',')
  const [retryState, setRetryState] = useState({ sessionId, partKey, count: 0 })
  if (retryState.sessionId !== sessionId || retryState.partKey !== partKey) setRetryState({ sessionId, partKey, count: 0 })
  const attempt = retryState.count
  const [state, setState] = useState<BundleState | null>(null)
  const active = enabled && sessionId !== ''
  const key = JSON.stringify([sessionId, partKey, attempt, active])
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
      void readBundle(sessionId, requested, signal).then((result) => {
        if (signal.aborted) return
        if (result !== null && typeof result.revision === 'string' && result.revision !== '') {
          for (const part of requested) {
            const val = result.parts[part]
            if (val !== undefined) storePart(sessionId, part, result.revision, val as never)
          }
        } else {
          cache?.delete(sessionId)
        }
        setState({ key, parts: result?.parts ?? null, error: false })
        timer = setTimeout(load, TTL)
      }, () => {
        if (signal.aborted) return
        setState({ key, parts: null, error: true })
      })
    }

    const cached = cache?.get(sessionId)
    const now = Date.now()
    let minRemaining = Infinity
    let allCached = cached !== undefined
    for (const part of requested) {
      const rem = (cached?.expires[part] ?? 0) - now
      if (cached?.parts[part] === undefined || rem <= 0) {
        allCached = false
        break
      }
      if (rem < minRemaining) minRemaining = rem
    }
    if (attempt === 0 && allCached && cached !== undefined) {
      setState({ key, parts: { ...cached.parts }, error: false })
      timer = setTimeout(load, minRemaining)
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
  }, [active, attempt, key, partKey, sessionId])

  const retry = (): void => { setRetryState({ sessionId, partKey, count: attempt + 1 }) }
  return { parts: current?.parts ?? null, loading: active && current === null, error: current?.error ?? false, retry }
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
