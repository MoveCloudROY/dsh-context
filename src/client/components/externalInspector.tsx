import { useState, type ReactElement } from 'react'
import type { FleetFamilyRow } from '../../shared/types'
import type { Translate } from '../i18n'
import type { ContextViewProps, SessionStandardProps } from '../services'
import { ExternalBadges } from './externalBadges'

export interface FleetViewProps extends SessionStandardProps {
  externalRow?: FleetFamilyRow
  onOpenExternal?: (row: FleetFamilyRow) => void
}

export interface InspectorViews {
  ContextView: (props: ContextViewProps) => ReactElement
  FleetView: (props: FleetViewProps) => ReactElement
}

interface ExternalInspectorProps extends InspectorViews {
  row: FleetFamilyRow
  onBack: () => void
  onOpenExternal: (row: FleetFamilyRow) => void
  t: Translate
}

export function ExternalInspector({ row, onBack, onOpenExternal, ContextView, FleetView, t }: ExternalInspectorProps): ReactElement {
  const [view, setView] = useState<'context' | 'fleet'>('context')
  const title = row.title ?? row.id
  return (
    <section className="lc-ov-page lc-ext-inspector" aria-label={t('external.inspector')}>
      <header className="lc-ext-header" data-window-drag>
        <div className="lc-ext-controls">
          <button type="button" className="lc-ov-settings lc-ext-back" onClick={onBack}>
            <span aria-hidden="true">‹</span>{t('external.back')}
          </button>
          <ExternalBadges row={row} t={t} />
          <div className="lc-gran lc-ext-tabs" role="group" aria-label={t('external.inspector')}>
            <button type="button" className={'lc-gran-btn' + (view === 'context' ? ' lc-gran-on' : '')}
              aria-pressed={view === 'context'} onClick={() => { setView('context') }}>{t('tab.context')}</button>
            <button type="button" className={'lc-gran-btn' + (view === 'fleet' ? ' lc-gran-on' : '')}
              aria-pressed={view === 'fleet'} onClick={() => { setView('fleet') }}>{t('tab.fleet')}</button>
          </div>
        </div>
        <h1>{title}</h1>
        {row.cwd !== undefined && <p className="lc-ext-path">{row.cwd}</p>}
      </header>
      <div className="lc-ov-pagescroll lc-ext-scroll" data-conversation-scroll="">
        {view === 'fleet' ? <FleetView sessionId={row.id} externalRow={row} onOpenExternal={onOpenExternal} />
          : row.fidelity === 'metadata-only' ? (
            <div className="lc-card lc-ext-metadata">
              <p>{t('external.metadataNote')}</p>
              <code>{row.id}</code>
            </div>
          ) : <ContextView sessionId={row.id} onOpenFleet={() => { setView('fleet') }} />}
      </div>
    </section>
  )
}
