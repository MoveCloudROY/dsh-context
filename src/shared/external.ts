export type HarnessKind = 'dsh' | 'claude' | 'codex' | 'antigravity'
export type OrchestratorKind = 'paseo'
export type ExternalSourceKind = Exclude<HarnessKind, 'dsh'> | OrchestratorKind
export type SessionFidelity = 'full' | 'summary-only' | 'metadata-only'
export type CotFidelity = 'plaintext' | 'summary' | 'none'
export type OrchestratorEdgeKind = 'spawn' | 'fork' | 'review-loop'
export type ExternalSessionId = `ext:${ExternalSourceKind}:${string}`

const EXTERNAL_ID = /^ext:(claude|codex|antigravity|paseo):([a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,255})$/u

export function parseExternalSessionId(id: unknown): { source: ExternalSourceKind; nativeId: string } | null {
  if (typeof id !== 'string') return null
  const match = EXTERNAL_ID.exec(id)
  if (match === null || match[2].includes('..')) return null
  return { source: match[1] as ExternalSourceKind, nativeId: match[2] }
}

export function isExternalSessionId(id: unknown): id is ExternalSessionId {
  return parseExternalSessionId(id) !== null
}

export function formatExternalSessionId(source: ExternalSourceKind, nativeId: string): ExternalSessionId {
  const id = `ext:${source}:${nativeId}`
  if (!isExternalSessionId(id)) throw new TypeError('Invalid external session id')
  return id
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
  cwd?: string
  title?: string
  parentSession?: string
  origin?: 'subagent' | 'side'
  inheritedEventCount?: number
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
