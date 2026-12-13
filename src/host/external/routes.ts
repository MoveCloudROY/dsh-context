import type { Context } from '@deepseek-ai/cordis'
import { isExternalSessionId, isSelectableRemoteHostId, type ExternalContentRequest } from '../../shared/external'
import type { ColdReadGate } from '../coldRead'
import type { Config } from '../config'
import { failure, mountPostRoute, readBody, reply } from '../postRoute'
import { asRecord } from '../record'
import type { ExternalRegistry } from './registry'

export const EXTERNAL_SOURCES_ROUTE = '/api/dsh-context/external/sources'
export const EXTERNAL_PREPARE_ROUTE = '/api/dsh-context/external/prepare'
export const CONTENT_ROUTE = '/api/dsh-context/content'

function contentRequestOf(body: unknown): ExternalContentRequest | null {
  const record = asRecord(body)
  if (record === null) return null
  const { sessionId, seq, nodeId, maxChars } = record
  if (!isExternalSessionId(sessionId) || (seq === undefined && nodeId === undefined)) return null
  if (seq !== undefined && (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0)) return null
  if (nodeId !== undefined && (typeof nodeId !== 'string' || nodeId.length > 512 || nodeId.trim() === '' || /\p{Cc}/u.test(nodeId))) return null
  if (maxChars !== undefined && (typeof maxChars !== 'number' || !Number.isSafeInteger(maxChars) || maxChars <= 0)) return null
  return {
    sessionId,
    ...(seq === undefined ? {} : { seq }),
    ...(nodeId === undefined ? {} : { nodeId }),
    ...(maxChars === undefined ? {} : { maxChars }),
  }
}

export function watchExternalRoutes(
  ctx: Context, registry: ExternalRegistry, coldReads: ColdReadGate, config: Config, refreshRemotes?: (syncHost?: string) => void,
): void {
  mountPostRoute({
    ctx,
    deps: ['connection'],
    path: EXTERNAL_SOURCES_ROUTE,
    label: 'dsh-context: external sources route',
    handler: () => async (request) => {
      const read = await readBody(request)
      const syncHost = read.ok ? asRecord(read.body)?.syncHost : undefined
      refreshRemotes?.(isSelectableRemoteHostId(syncHost) ? syncHost : undefined)
      return reply({ ok: true, value: registry.sources(config) })
    },
  })
  mountPostRoute({
    ctx,
    deps: ['connection'],
    path: EXTERNAL_PREPARE_ROUTE,
    label: 'dsh-context: external prepare route',
    handler: () => async (request) => {
      const read = await readBody(request)
      if (!read.ok) return read.response
      const record = asRecord(read.body)
      if (!isExternalSessionId(record?.sessionId)) return failure('dsh-context/bad-request', 'invalid external prepare request')
      refreshRemotes?.()
      const value = await registry.prepareRemoteStatus(record.sessionId, { force: record.force === true })
      return reply({ ok: true, value })
    },
  })
  mountPostRoute({
    ctx,
    deps: ['connection'],
    path: CONTENT_ROUTE,
    label: 'dsh-context: external content route',
    handler: () => async (request) => {
      const read = await readBody(request)
      if (!read.ok) return read.response
      const content = contentRequestOf(read.body)
      if (content === null) return failure('dsh-context/bad-request', 'invalid external content request')
      refreshRemotes?.()
      const { sessionId, ...query } = content
      await registry.prepareRemote(sessionId)
      const value = await coldReads.admit(() => registry.readContent(sessionId, query))
      return reply({ ok: true, value: value ?? null })
    },
  })
}
