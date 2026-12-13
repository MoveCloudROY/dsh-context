export type HarnessKind = 'dsh' | 'claude' | 'codex' | 'antigravity'
export type OrchestratorKind = 'paseo'
export type ExternalSourceKind = Exclude<HarnessKind, 'dsh'> | OrchestratorKind
export type SessionFidelity = 'full' | 'summary-only' | 'metadata-only'
export type CotFidelity = 'plaintext' | 'summary' | 'none'
export type OrchestratorEdgeKind = 'spawn' | 'fork' | 'review-loop'
export type ExternalSessionId = `ext:${ExternalSourceKind}:${string}` | `ext:${ExternalSourceKind}@${string}:${string}`

const HOST_ID_PATTERN = '[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}'
const REMOTE_HOST_ID = new RegExp(`^${HOST_ID_PATTERN}$`, 'u')
const EXTERNAL_ID = new RegExp(`^ext:(claude|codex|antigravity|paseo)(?:@(${HOST_ID_PATTERN}))?:([a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,255})$`, 'u')

export function isRemoteHostId(value: unknown): value is string {
  return typeof value === 'string' && REMOTE_HOST_ID.test(value)
}

export function isSelectableRemoteHostId(value: unknown): value is string {
  return isRemoteHostId(value) && value !== 'all' && value !== 'local'
}

export function parseExternalSessionId(id: unknown): { source: ExternalSourceKind; nativeId: string; hostId?: string } | null {
  if (typeof id !== 'string') return null
  const match = EXTERNAL_ID.exec(id)
  if (match === null) return null
  const [, source, , nativeId] = match
  if (nativeId.includes('..')) return null
  const hostId = match.at(2)
  return { source: source as ExternalSourceKind, nativeId, ...(hostId === undefined ? {} : { hostId }) }
}

export function isExternalSessionId(id: unknown): id is ExternalSessionId {
  return parseExternalSessionId(id) !== null
}

export function formatExternalSessionId(source: ExternalSourceKind, nativeId: string, hostId?: string): ExternalSessionId {
  if (typeof source !== 'string' || typeof nativeId !== 'string' || (hostId !== undefined && typeof hostId !== 'string')) {
    throw new TypeError('Invalid external session id')
  }
  const id: ExternalSessionId = hostId === undefined ? `ext:${source}:${nativeId}` : `ext:${source}@${hostId}:${nativeId}`
  if (parseExternalSessionId(id)?.source !== source) throw new TypeError('Invalid external session id')
  return id
}

export function remoteHostIdOf(id: unknown): string | undefined {
  return parseExternalSessionId(id)?.hostId
}

export function scopeExternalSessionId(id: ExternalSessionId, hostId: string): ExternalSessionId {
  const parsed = parseExternalSessionId(id)
  if (parsed === null || !isRemoteHostId(hostId)) throw new TypeError('Invalid external session id')
  return `ext:${parsed.source}@${hostId}:${parsed.nativeId}`
}

export function unscopeExternalSessionId(id: ExternalSessionId): ExternalSessionId {
  const parsed = parseExternalSessionId(id)
  if (parsed === null) throw new TypeError('Invalid external session id')
  return `ext:${parsed.source}:${parsed.nativeId}`
}

export interface ExternalSourceSummary {
  source: ExternalSourceKind
  version: number
  enabled: boolean
  configuredRoot: boolean
}

export interface ExternalSessionMeta {
  id: ExternalSessionId
  createdAt: number
  updatedAt: number
  fidelity: SessionFidelity
  cotFidelity: CotFidelity
  hostId?: string
  hostLabel?: string
  cwd?: string
  title?: string
  parentSession?: string
  origin?: 'subagent' | 'side'
  inheritedEventCount?: number
}

export type RemoteSyncPhase = 'connecting' | 'listing' | 'metadata' | 'transcripts'

export interface RemoteHostSummary {
  hostId: string
  label: string
  transport: 'ssh' | 'relay'
  status: 'idle' | 'syncing' | 'ready' | 'offline'
  lastSyncAt?: number
  phase?: RemoteSyncPhase
  syncedFiles?: number
  totalFiles?: number
}

export interface RemotePrepareResult {
  status: 'ready' | 'syncing' | 'offline' | 'metadata-only'
  sessionId?: ExternalSessionId
  fidelity?: SessionFidelity
  cotFidelity?: CotFidelity
  syncedBytes?: number
  totalBytes?: number
}

export interface ExternalContentRequest {
  sessionId: ExternalSessionId
  seq?: number
  nodeId?: string
  maxChars?: number
}

export interface ExternalContentBlock {
  kind: string
  text: string
}

export interface ExternalContentResponse {
  blocks: readonly ExternalContentBlock[]
  truncated: boolean
}
