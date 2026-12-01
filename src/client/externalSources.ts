import type { CotFidelity, SessionFidelity } from '../shared/external'
import type { OverviewSourceFilter, OverviewSummary } from '../shared/types'
import { asRecord } from '../shared/decode'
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

export async function readEnabledExternalSources(signal: AbortSignal): Promise<readonly string[]> {
  return await postRouteQuietly(EXTERNAL_SOURCES_ROUTE, {}, (value) => {
    const data = asRecord(value)
    if (!Array.isArray(data?.sources)) return null
    return data.sources.flatMap((raw: unknown) => {
      const row = asRecord(raw)
      return row?.enabled === true && typeof row.source === 'string' ? [row.source] : []
    })
  }, { label: 'external sources', signal }) ?? []
}
