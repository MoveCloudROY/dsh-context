import { isRemoteHostId, type CotFidelity, type RemoteHostSummary, type SessionFidelity } from '../shared/external'
import type { OverviewSourceFilter, OverviewSummary } from '../shared/types'
import { asPlainObject, asRecord } from '../shared/decode'
import { EXTERNAL_SOURCES_ROUTE } from './apiRoutes'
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
  return isRemoteHostId(value) && value !== 'all' && value !== 'local'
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

function remoteHostOf(value: unknown): RemoteHostSummary[] {
  const row = asRecord(value)
  if (row === null) return []
  const { hostId, transport, status, lastSyncAt } = row
  const label = hostLabelOf(row.label)
  if (!isOverviewRemoteHost(hostId) || label === undefined
    || (transport !== 'ssh' && transport !== 'relay')
    || (status !== 'idle' && status !== 'syncing' && status !== 'ready' && status !== 'offline')) return []
  return [{
    hostId,
    label,
    transport,
    status,
    ...(typeof lastSyncAt === 'number' && Number.isFinite(lastSyncAt) && lastSyncAt >= 0 ? { lastSyncAt } : {}),
  }]
}

export interface ExternalCapabilities {
  enabled: readonly string[]
  remotes: readonly RemoteHostSummary[]
}

export async function readExternalCapabilities(signal?: AbortSignal): Promise<ExternalCapabilities | null> {
  return await postRouteQuietly(EXTERNAL_SOURCES_ROUTE, {}, (value) => {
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
