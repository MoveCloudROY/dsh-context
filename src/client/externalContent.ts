import { useMemo } from 'react'
import { isExternalSessionId, type ExternalSessionId } from '../shared/external'
import { asRecord } from '../shared/decode'
import { CONTENT_ROUTE } from './apiRoutes'
import { lruTouch, lruTrim } from './boundedCache'
import { makeContentFetcher, makeHeaderFetcher, useHistoryFace } from './historyPage'
import { postRoute } from './route'
import { imageLoaderOf, sessionAddressOf, type ClientCtx, type ContentFetcher, type ConversationNodeLike, type HeaderFetcher } from './services'

const MAX_READS = 64
const READ_TTL_MS = 60_000
const HEADER_READ_CHARS = 65_536

interface ExternalContent extends ConversationNodeLike {
  content: readonly Record<string, unknown>[]
}

type ExternalContentFetcher = (seq: number, nodeId?: string, maxChars?: number) => Promise<ExternalContent | null>

interface ContentRead {
  pending: ReturnType<ExternalContentFetcher>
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

export function makeExternalContentFetcher(sessionId: ExternalSessionId): ExternalContentFetcher {
  const reads = new Map<string, ContentRead>()
  const read: ExternalContentFetcher = (seq, nodeId, maxChars) => postRoute(
    CONTENT_ROUTE, { sessionId, seq, nodeId, maxChars }, (value) => {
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
    },
    { label: 'external content' },
  )
  return (seq, nodeId, maxChars) => {
    const key = JSON.stringify([seq, nodeId, maxChars])
    const now = Date.now()
    const cached = reads.get(key)
    if (cached !== undefined && cached.expiresAt > now) {
      lruTouch(reads, key)
      return cached.pending
    }
    const evict = (): void => {
      if (reads.get(key)?.pending === pending) reads.delete(key)
    }
    const pending = read(seq, nodeId, maxChars).then((node) => {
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
  const { fetchContent, fetchHeader } = useMemo(() => {
    if (isExternalSessionId(sessionId)) {
      const fetchContent = makeExternalContentFetcher(sessionId)
      const fetchHeader: HeaderFetcher = async (seq) => {
        const node = await fetchContent(seq, undefined, HEADER_READ_CHARS)
        if (node === null) return null
        const text = node.content.flatMap(block => block.kind === 'text' && typeof block.text === 'string' ? [block.text] : [])
        return text.length === 0 ? null : { system: text.join('\n\n'), tools: [], ...(node.truncated === true ? { truncated: true } : {}) }
      }
      return { fetchContent, fetchHeader }
    }
    return {
      fetchContent: contentFetcherOf(ctx, sessionId),
      fetchHeader: sessionId && nativeHistory !== undefined ? makeHeaderFetcher(() => sessionAddressOf(ctx, sessionId)) : undefined,
    }
  }, [ctx, sessionId, nativeHistory])
  return { loadImage, fetchContent, fetchHeader }
}
