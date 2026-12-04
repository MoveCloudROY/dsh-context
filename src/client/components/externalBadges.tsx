import type { ReactElement } from 'react'
import { parseExternalSessionId } from '../../shared/external'
import type { OverviewRow } from '../../shared/types'
import { SOURCE_NAMES } from '../externalSources'
import type { Translate } from '../i18n'

export type SessionBadges = Pick<OverviewRow, 'id' | 'source' | 'orchestrator' | 'fidelity' | 'cotFidelity' | 'hostId' | 'hostLabel'>

export function ExternalBadges({ row, t }: { row: SessionBadges; t: Translate }): ReactElement | null {
  const source = row.source ?? parseExternalSessionId(row.id)?.source
  const orchestrator = row.orchestrator === source ? undefined : row.orchestrator
  const fidelity = row.fidelity === 'metadata-only' ? 'external.fidelity.metadata'
    : row.cotFidelity === 'summary' ? 'external.fidelity.summaryCot'
      : row.fidelity === 'summary-only' ? 'external.fidelity.summary' : null
  if (source === undefined && orchestrator === undefined && fidelity === null && row.hostId === undefined) return null
  return (
    <span className="lc-ext-badges">
      {source !== undefined && <span className="lc-ext-badge">{SOURCE_NAMES[source]}</span>}
      {orchestrator !== undefined && <span className="lc-ext-badge">{SOURCE_NAMES[orchestrator]}</span>}
      {fidelity !== null && <span className="lc-ext-badge lc-ext-fidelity">{t(fidelity)}</span>}
      {row.hostId !== undefined && <span className="lc-ext-badge lc-ext-host">{row.hostLabel ?? row.hostId}</span>}
    </span>
  )
}
