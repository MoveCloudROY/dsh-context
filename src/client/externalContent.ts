import { useMemo } from 'react'
import { isExternalSessionId, type ExternalSessionId } from '../shared/external'
import { asRecord } from '../shared/decode'
import { CONTENT_ROUTE } from './apiRoutes'
import { lruTouch, lruTrim } from './boundedCache'
import { makeContentFetcher, makeHeaderFetcher, useHistoryFace } from './historyPage'
import { postRoute } from './route'
import { imageLoaderOf, sessionAddressOf, type ClientCtx, type ContentFetcher } from './services'

const MAX_READS = 64
const READ_TTL_MS = 60_000

interface ContentRead {
  pending: ReturnType<ContentFetcher>
  expiresAt: number
}

function toolCallOf(text: string): { kind: string; name?: string; argsRaw: string } {
  try {
    const call = asRecord(JSON.parse(text))
    if (typeof call?.name === 'string' && 'args' in call) {
      return { kind: 'tool-call', name: call.name, argsRaw: JSON.stringify(call.args) }
    }
  } catch {}
  return { kind: 'tool-call', argsRaw: text }
}

export function makeExternalContentFetcher(sessionId: ExternalSessionId): ContentFetcher {
  const reads = new Map<string, ContentRead>()
  const read: ContentFetcher = (seq, nodeId) => postRoute(CONTENT_ROUTE, { sessionId, seq, nodeId }, (value) => {
    const data = asRecord(value)
    if (!Array.isArray(data?.blocks) || typeof data.truncated !== 'boolean') return null
    const blocks = data.blocks.flatMap<Record<string, unknown>>((raw: unknown) => {
      const block = asRecord(raw)
      if (typeof block?.kind !== 'string' || typeof block.text !== 'string') return []
      const { kind, text } = block
      if (kind === 'tool-call') return [toolCallOf(text)]
      if (kind === 'tool-result') return [{ kind, content: [{ kind: 'text', text }] }]
      return [{ kind, text }]
    })
    return { kind: 'external', seq, content: blocks, ...(data.truncated ? { truncated: true } : {}) }
  }, { label: 'external content' })
  return (seq, nodeId) => {
    const key = nodeId === undefined ? String(seq) : `${seq}:${nodeId}`
    const now = Date.now()
    const cached = reads.get(key)
    if (cached !== undefined && cached.expiresAt > now) {
      lruTouch(reads, key)
      return cached.pending
    }
    const evict = (): void => {
      if (reads.get(key)?.pending === pending) reads.delete(key)
    }
    const pending = read(seq, nodeId).then((node) => {
      if (node === null) evict()
      return node
    }, (error: unknown) => {
      evict()
      throw error
    })
    reads.delete(key)
    reads.set(key, { pending, expiresAt: now + READ_TTL_MS })
    lruTrim(reads, MAX_READS)
    return pending
  }
}

export function contentFetcherOf(ctx: ClientCtx, sessionId: string | undefined): ContentFetcher | undefined {
  if (isExternalSessionId(sessionId)) return makeExternalContentFetcher(sessionId)
  return sessionId ? makeContentFetcher(() => sessionAddressOf(ctx, sessionId)) : undefined
}

export function useContextContent(ctx: ClientCtx, sessionId: string | undefined) {
  const historyFace = useHistoryFace()
  const nativeId = isExternalSessionId(sessionId) ? undefined : sessionId
  const nativeHistory = nativeId === undefined ? undefined : historyFace
  const loadImage = useMemo(() => imageLoaderOf(ctx, nativeId), [ctx, nativeId])
  const fetchContent = useMemo(() => contentFetcherOf(ctx, sessionId), [ctx, sessionId, nativeHistory])
  const fetchHeader = useMemo(
    () => nativeId && nativeHistory !== undefined ? makeHeaderFetcher(() => sessionAddressOf(ctx, nativeId)) : undefined,
    [ctx, nativeId, nativeHistory],
  )
  return { loadImage, fetchContent, fetchHeader }
}
