import {
  isExternalSessionId, isSelectableRemoteHostId,
  type CotFidelity, type RemoteHostSummary, type RemotePrepareResult, type RemoteSyncPhase, type SessionFidelity,
} from '../shared/external'
import type { OverviewSourceFilter, OverviewSummary } from '../shared/types'
import { asPlainObject, asRecord } from '../shared/decode'
import { EXTERNAL_PREPARE_ROUTE, EXTERNAL_SOURCES_ROUTE } from './apiRoutes'
import { postRouteQuietly } from './route'

export const FIDELITIES: readonly SessionFidelity[] = ['full', 'summary-only', 'metadata-only']
export const COT_FIDELITIES: readonly CotFidelity[] = ['plaintext', 'summary', 'none']

export function oneOf<T>(choices: readonly T[], value: unknown): T | undefined {
  return choices.find(choice => choice === value)
}

export const SESSION_SOURCES = ['dsh', 'claude', 'codex', 'antigravity', 'paseo'] as const

export const EXTERNAL_SOURCES = SESSION_SOURCES.slice(1)

export const SOURCE_NAMES = {
  dsh: 'DSH',
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
  paseo: 'Paseo',
} satisfies Record<Exclude<OverviewSourceFilter, 'all'>, string>

export function sourceCountsOf(value: unknown): OverviewSummary['sourceCounts'] {
  const record = asRecord(value)
  if (record === null) return undefined
  const counts: NonNullable<OverviewSummary['sourceCounts']> = {}
  for (const source of SESSION_SOURCES) {
    const count = record[source]
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) counts[source] = count
  }
  return counts
}

export function isOverviewRemoteHost(value: unknown): value is string {
  return isSelectableRemoteHostId(value)
}

function hostTableOf<T>(value: unknown, decode: (entry: unknown) => T | undefined): Record<string, T> | undefined {
  const record = asPlainObject(value)
  if (record === null) return undefined
  const table: Record<string, T> = {}
  for (const [key, entry] of Object.entries(record)) {
    if (key !== 'local' && !isOverviewRemoteHost(key)) continue
    const decoded = decode(entry)
    if (decoded !== undefined) table[key] = decoded
  }
  return table
}

function hostLabelOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined
}

export function hostCountsOf(value: unknown): OverviewSummary['hostCounts'] {
  return hostTableOf(value, entry =>
    typeof entry === 'number' && Number.isSafeInteger(entry) && entry >= 0 ? entry : undefined)
}

export function hostLabelsOf(value: unknown): OverviewSummary['hostLabels'] {
  return hostTableOf(value, hostLabelOf)
}

export function remoteHostFieldsOf(row: Record<string, unknown>): { hostId?: string; hostLabel?: string } {
  if (!isOverviewRemoteHost(row.hostId)) return {}
  const hostLabel = hostLabelOf(row.hostLabel)
  return { hostId: row.hostId, ...(hostLabel === undefined ? {} : { hostLabel }) }
}

const SYNC_PHASES: readonly RemoteSyncPhase[] = ['connecting', 'listing', 'metadata', 'transcripts']

function countFieldOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function remoteHostOf(value: unknown): RemoteHostSummary[] {
  const row = asRecord(value)
  if (row === null) return []
  const { hostId, transport, status, lastSyncAt } = row
  const label = hostLabelOf(row.label)
  if (!isOverviewRemoteHost(hostId) || label === undefined
    || (transport !== 'ssh' && transport !== 'relay')
    || (status !== 'idle' && status !== 'syncing' && status !== 'ready' && status !== 'offline')) return []
  const phase = oneOf(SYNC_PHASES, row.phase)
  const syncedFiles = countFieldOf(row.syncedFiles)
  const totalFiles = countFieldOf(row.totalFiles)
  return [{
    hostId,
    label,
    transport,
    status,
    ...(typeof lastSyncAt === 'number' && Number.isFinite(lastSyncAt) && lastSyncAt >= 0 ? { lastSyncAt } : {}),
    ...(phase === undefined ? {} : { phase }),
    ...(syncedFiles === undefined ? {} : { syncedFiles }),
    ...(totalFiles === undefined ? {} : { totalFiles }),
  }]
}

export interface ExternalCapabilities {
  enabled: readonly string[]
  remotes: readonly RemoteHostSummary[]
}

export async function readExternalCapabilities(
  signal?: AbortSignal,
  syncHost?: string,
): Promise<ExternalCapabilities | null> {
  const body = isOverviewRemoteHost(syncHost) ? { syncHost } : {}
  return await postRouteQuietly(EXTERNAL_SOURCES_ROUTE, body, (value) => {
    const data = asRecord(value)
    if (!Array.isArray(data?.sources)) return null
    const enabled = data.sources.flatMap((raw: unknown) => {
      const row = asRecord(raw)
      const source = oneOf(EXTERNAL_SOURCES, row?.source)
      return row?.enabled === true && source !== undefined ? [source] : []
    })
    return { enabled, remotes: Array.isArray(data.remotes) ? data.remotes.flatMap(remoteHostOf) : [] }
  }, { label: 'external sources', ...(signal === undefined ? {} : { signal }) })
}

const PREPARE_STATUSES: readonly RemotePrepareResult['status'][] = ['ready', 'syncing', 'offline', 'metadata-only']

export async function prepareExternalSession(
  sessionId: string,
  options?: { force?: boolean; signal?: AbortSignal },
): Promise<RemotePrepareResult | null> {
  const body = options?.force === true ? { sessionId, force: true } : { sessionId }
  return await postRouteQuietly(EXTERNAL_PREPARE_ROUTE, body, (value) => {
    const data = asRecord(value)
    const status = oneOf(PREPARE_STATUSES, data?.status)
    if (status === undefined) return null
    const resolved = isExternalSessionId(data?.sessionId) ? data.sessionId : undefined
    const fidelity = oneOf(FIDELITIES, data?.fidelity)
    const cotFidelity = oneOf(COT_FIDELITIES, data?.cotFidelity)
    const syncedBytes = countFieldOf(data?.syncedBytes)
    const totalBytes = countFieldOf(data?.totalBytes)
    return {
      status,
      ...(resolved === undefined ? {} : { sessionId: resolved }),
      ...(fidelity === undefined ? {} : { fidelity }),
      ...(cotFidelity === undefined ? {} : { cotFidelity }),
      ...(syncedBytes === undefined ? {} : { syncedBytes }),
      ...(totalBytes === undefined ? {} : { totalBytes }),
    }
  }, { label: 'external prepare', ...(options?.signal === undefined ? {} : { signal: options.signal }) })
}
