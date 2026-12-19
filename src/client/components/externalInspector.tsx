import { useEffect, useRef, useState, type ReactElement } from 'react'
import { parseExternalSessionId } from '../../shared/external'
import type { FleetFamilyRow } from '../../shared/types'
import { prepareExternalSession } from '../externalSources'
import { fmtBytes } from '../format'
import type { Translate } from '../i18n'
import { invalidate } from '../invalidation'
import type { ClientCtx, ContextViewProps, SessionStandardProps } from '../services'
import type { ContextSettings } from '../settings'
import { AnalysisView } from './analysisView'
import { AgentDockToggleButton } from './agentDock'
import { ExternalBadges } from './externalBadges'
import { useAgentDock } from '../agentDock'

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
  agent?: { ctx: ClientCtx; settings: ContextSettings }
}

const views = ['context', 'fleet', 'analysis'] as const
const PREPARE_POLL_MS = 2_500

export function ExternalInspector({ row, onBack, onOpenExternal, ContextView, FleetView, t, agent }: ExternalInspectorProps): ReactElement {
  const dock = useAgentDock()
  const [view, setView] = useState<(typeof views)[number]>('context')
  const [resolved, setResolved] = useState<{ fromId: string; row: FleetFamilyRow } | null>(null)
  const [remoteState, setRemoteState] = useState<'syncing' | 'offline' | 'metadata-only'>('syncing')
  const [progress, setProgress] = useState<{ syncedBytes: number; totalBytes: number } | null>(null)
  const [retryCount, setRetryCount] = useState(0)
  const forceRef = useRef(false)
  const active = resolved !== null && resolved.fromId === row.id ? resolved.row : row
  const latestRef = useRef({ active, onOpenExternal })
  latestRef.current = { active, onOpenExternal }
  const needsPrepare = active.fidelity === 'metadata-only' && active.hostId !== undefined && view !== 'fleet'

  useEffect(() => {
    if (!needsPrepare) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let force = forceRef.current
    forceRef.current = false
    setRemoteState('syncing')
    setProgress(null)
    const poll = async (): Promise<void> => {
      const result = await prepareExternalSession(active.id, { force, signal: controller.signal })
      force = false
      if (controller.signal.aborted) return
      if (result?.status === 'ready' && result.sessionId !== undefined) {
        const current = latestRef.current.active
        const upgraded: FleetFamilyRow = {
          ...current,
          id: result.sessionId,
          fidelity: result.fidelity ?? 'full',
          ...(result.cotFidelity === undefined ? {} : { cotFidelity: result.cotFidelity }),
        }
        delete upgraded.source
        setResolved({ fromId: row.id, row: upgraded })
        latestRef.current.onOpenExternal(upgraded)
        invalidate('overview')
        for (const id of new Set([active.id, result.sessionId])) invalidate('heads', { sessionId: id })
        return
      }
      if (result?.status === 'syncing') {
        setRemoteState('syncing')
        setProgress(result.totalBytes !== undefined && result.totalBytes > 0
          ? { syncedBytes: result.syncedBytes ?? 0, totalBytes: result.totalBytes }
          : null)
        timer = setTimeout(() => { void poll() }, PREPARE_POLL_MS)
        return
      }
      setProgress(null)
      setRemoteState(result?.status === 'metadata-only' ? 'metadata-only' : 'offline')
    }
    void poll()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [needsPrepare, active.id, row.id, retryCount])

  const title = active.title ?? active.id
  const hostName = active.hostLabel ?? active.hostId ?? ''
  const pct = progress === null ? 0 : Math.min(100, Math.round((progress.syncedBytes / progress.totalBytes) * 100))
  const syncLabel = progress === null
    ? t('external.syncingSession', { host: hostName })
    : `${t('external.syncingSession', { host: hostName })} (${fmtBytes(progress.syncedBytes)} / ${fmtBytes(progress.totalBytes)})`
  return (
    <section className="lc-ov-page lc-ext-inspector" aria-label={t('external.inspector')}>
      <header className="lc-ext-header" data-window-drag>
        <div className="lc-ext-controls">
          <button type="button" className="lc-ov-settings lc-ext-back" onClick={onBack}>
            <span aria-hidden="true">‹</span>{t('external.back')}
          </button>
          <ExternalBadges row={active} t={t} />
          <div className="lc-gran lc-ext-tabs" role="group" aria-label={t('external.inspector')}>
            {views.map(id => <button key={id} type="button" className={'lc-gran-btn' + (view === id ? ' lc-gran-on' : '')}
              aria-pressed={view === id} onClick={() => { setView(id) }}>{t(`tab.${id}`)}</button>)}
          </div>
          {dock !== null && (
            <AgentDockToggleButton dock={dock} t={t} defaultTarget={{ sourceSessionId: active.id, cwd: active.cwd }} />
          )}
        </div>
        <h1>{title}</h1>
        {active.cwd !== undefined && <p className="lc-ext-path">{active.cwd}</p>}
      </header>
      <div key={view} className="lc-ov-pagescroll lc-ext-scroll" data-conversation-scroll="">
        {view === 'fleet' ? <FleetView sessionId={active.id} externalRow={active} onOpenExternal={onOpenExternal} />
          : active.fidelity === 'metadata-only' ? (
            <div className="lc-card lc-ext-metadata" role={needsPrepare && remoteState !== 'metadata-only' ? 'status' : undefined}>
              {needsPrepare && remoteState === 'syncing' ? (
                <div className="lc-ext-sync-row lc-ext-sync-row-syncing">
                  <span className="lc-ext-host-dot lc-ext-host-dot-syncing" aria-hidden="true" />
                  <span className="lc-ext-sync-text">{syncLabel}</span>
                  <span className="lc-ext-sync-bar" aria-hidden="true">
                    <span
                      className={'lc-ext-sync-fill' + (progress === null ? ' lc-ext-sync-fill-indet' : '')}
                      style={progress === null ? undefined : { width: `${pct}%` }}
                    />
                  </span>
                </div>
              ) : needsPrepare && remoteState === 'offline' ? (
                <div className="lc-ext-sync-row lc-ext-sync-row-offline">
                  <span className="lc-ext-host-dot lc-ext-host-dot-offline" aria-hidden="true" />
                  <span className="lc-ext-sync-text">{t('external.sessionOffline', { host: hostName })}</span>
                  <button type="button" className="lc-ext-sync-retry" onClick={() => { forceRef.current = true; setRetryCount(n => n + 1) }}>
                    {t('error.retry')}
                  </button>
                </div>
              ) : (
                <p>{t('external.metadataNote')}</p>
              )}
              <code>{active.id}</code>
            </div>
          ) : view === 'analysis' ? (
            <AnalysisView
              sessionId={active.id}
              t={t}
              agent={agent === undefined ? undefined : {
                ...agent, title, cwd: active.cwd, source: active.source ?? parseExternalSessionId(active.id)?.source, preferSidebar: false,
              }}
              onJump={() => { setView('context') }}
              onOpenSession={(id, title) => {
                const parsed = parseExternalSessionId(id)
                const source = parsed?.source ?? active.source
                const hostId = parsed?.hostId ?? active.hostId
                const hostLabel = hostId === active.hostId ? active.hostLabel : hostId
                onOpenExternal({
                  id,
                  source,
                  title,
                  ...(hostId === undefined ? {} : { hostId }),
                  ...(hostLabel === undefined ? {} : { hostLabel }),
                  fidelity: source === 'paseo' ? 'metadata-only' : 'full',
                  cotFidelity: source === 'codex' ? 'summary' : source === 'paseo' ? 'none' : 'plaintext',
                  updatedAt: Date.now(),
                })
              }}
            />
          ) : (
            <ContextView
              sessionId={active.id}
              cwd={active.cwd}
              onOpenFleet={() => { setView('fleet') }}
              onReturnAnalysis={() => { setView('analysis') }}
            />
          )}
      </div>
    </section>
  )
}
