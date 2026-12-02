import { useState, type ReactElement } from 'react'
import type { FleetFamilyRow } from '../../shared/types'
import type { Translate } from '../i18n'
import type { ContextViewProps, SessionStandardProps } from '../services'
import { AnalysisView } from './analysisView'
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

const views = ['context', 'fleet', 'analysis'] as const

export function ExternalInspector({ row, onBack, onOpenExternal, ContextView, FleetView, t }: ExternalInspectorProps): ReactElement {
  const [view, setView] = useState<(typeof views)[number]>('context')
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
            {views.map(id => <button key={id} type="button" className={'lc-gran-btn' + (view === id ? ' lc-gran-on' : '')}
              aria-pressed={view === id} onClick={() => { setView(id) }}>{t(`tab.${id}`)}</button>)}
          </div>
        </div>
        <h1>{title}</h1>
        {row.cwd !== undefined && <p className="lc-ext-path">{row.cwd}</p>}
      </header>
      <div key={view} className="lc-ov-pagescroll lc-ext-scroll" data-conversation-scroll="">
        {view === 'fleet' ? <FleetView sessionId={row.id} externalRow={row} onOpenExternal={onOpenExternal} />
          : row.fidelity === 'metadata-only' ? (
            <div className="lc-card lc-ext-metadata">
              <p>{t('external.metadataNote')}</p>
              <code>{row.id}</code>
            </div>
          ) : view === 'analysis' ? <AnalysisView sessionId={row.id} t={t} onJump={() => { setView('context') }} />
            : <ContextView sessionId={row.id} onOpenFleet={() => { setView('fleet') }} />}
      </div>
    </section>
  )
}
