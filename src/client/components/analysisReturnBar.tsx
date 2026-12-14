import { useCallback, useEffect, type ReactElement } from 'react'
import type { Translate } from '../i18n'
import { activateViewTab, clearAnalysisReturn, returnToAnalysis, stepAnalysisReturn, useAnalysisReturn } from '../viewFocus'

interface AnalysisReturnBarProps {
  sessionId: string | undefined
  t: Translate
  onReturn?: () => void
}

export function AnalysisReturnBar({ sessionId, t, onReturn }: AnalysisReturnBarProps): ReactElement | null {
  const state = useAnalysisReturn(sessionId)
  const triggerReturn = useCallback((): void => {
    returnToAnalysis(sessionId as string, () => {
      if (onReturn !== undefined) onReturn()
      else activateViewTab(t('tab.analysis'))
    })
  }, [sessionId, onReturn, t])

  useEffect(() => {
    if (state === null) return undefined
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (event.key !== 'ArrowLeft') return
      event.preventDefault()
      triggerReturn()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [state, triggerReturn])

  if (state === null || sessionId === undefined) return null
  const current = state.items.at(state.index)
  if (current === undefined) return null
  const pos = current.step ?? current.seq
  const canPrev = state.index > 0
  const canNext = state.index < state.items.length - 1

  return (
    <div className="lc-analysis-return" role="region" aria-label={t('analysis.return.label')}>
      <div className="lc-analysis-return-left">
        <button type="button" className="lc-analysis-return-btn" onClick={triggerReturn}>
          <span aria-hidden="true">‹</span>
          {t('analysis.return.back')}
        </button>
        <div className="lc-analysis-return-meta">
          <span className="lc-analysis-return-dot" aria-hidden="true" />
          <span className="lc-analysis-return-text">
            {t('analysis.return.crumb', {
              step: pos,
              title: current.title,
              index: state.index + 1,
              total: state.items.length,
            })}
          </span>
          {current.tag !== undefined && <span className="lc-analysis-badge">{current.tag}</span>}
        </div>
      </div>
      <div className="lc-analysis-return-actions">
        {state.items.length > 1 && (
          <>
            <button type="button" className="lc-analysis-action" disabled={!canPrev}
              onClick={() => { stepAnalysisReturn(sessionId, -1) }}>
              ‹ {t('analysis.return.prev')}
            </button>
            <button type="button" className="lc-analysis-action" disabled={!canNext}
              onClick={() => { stepAnalysisReturn(sessionId, 1) }}>
              {t('analysis.return.next')} ›
            </button>
          </>
        )}
        <button type="button" className="lc-analysis-action lc-analysis-return-close"
          aria-label={t('analysis.return.dismiss')}
          onClick={() => { clearAnalysisReturn(sessionId) }}>
          ×
        </button>
      </div>
    </div>
  )
}
