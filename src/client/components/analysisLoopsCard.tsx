import { useMemo, type ReactElement } from 'react'
import { groupFindings, type EnrichedFinding, type FindingSeverity } from '../analysisModel'
import { fmt, fmtShare } from '../format'
import type { Translate } from '../i18n'

interface AnalysisLoopsCardProps {
  findings: readonly EnrichedFinding[]
  severity: 'all' | FindingSeverity
  onSeverityChange: (value: 'all' | FindingSeverity) => void
  selectedInteraction: number | null
  onClearInteraction: () => void
  selectedKey: string | null
  onSelectKey: (key: string) => void
  onJumpEvidence: (finding: EnrichedFinding, queue: readonly EnrichedFinding[]) => void
  onAskFinding?: (finding: EnrichedFinding) => ReactElement
  t: Translate
}

export function AnalysisLoopsCard({
  findings, severity, onSeverityChange, selectedInteraction, onClearInteraction,
  selectedKey, onSelectKey, onJumpEvidence, onAskFinding, t,
}: AnalysisLoopsCardProps): ReactElement {
  const byInteraction = useMemo(() => (
    selectedInteraction === null
      ? findings
      : findings.filter(item => item.interactionIndex === selectedInteraction)
  ), [findings, selectedInteraction])

  const counts = useMemo(() => {
    const out = { all: byInteraction.length, high: 0, rework: 0, low: 0 }
    for (const item of byInteraction) out[item.severity]++
    return out
  }, [byInteraction])

  const visible = useMemo(() => (
    severity === 'all' ? byInteraction : byInteraction.filter(item => item.severity === severity)
  ), [byInteraction, severity])

  const groups = useMemo(() => groupFindings(visible), [visible])

  const active = useMemo(() => {
    if (visible.length === 0) return null
    if (selectedKey !== null) {
      const exact = visible.find(item => item.key === selectedKey)
      if (exact !== undefined) return exact
    }
    return visible[0]
  }, [visible, selectedKey])

  return (
    <section className="lc-card lc-analysis-card lc-an-full" data-analysis-part="cot">
      <div className="lc-an-card-head">
        <div className="lc-an-head-left">
          <h2>{t('analysis.p2.title')}</h2>
          {selectedInteraction !== null && (
            <button type="button" className="lc-analysis-badge lc-an-filter-chip" onClick={onClearInteraction}>
              {t('analysis.p2.interFilter', { n: selectedInteraction })} ×
            </button>
          )}
        </div>
        <div className="lc-gran" role="group" aria-label={t('analysis.p2.severityLabel')}>
          {(['all', 'high', 'rework', 'low'] as const).map(level => (
            <button key={level} type="button"
              className={'lc-gran-btn' + (severity === level ? ' lc-gran-on' : '')}
              aria-pressed={severity === level}
              onClick={() => { onSeverityChange(level) }}>
              {t(`analysis.p2.sev.${level}`)} <span className="lc-an-count">{counts[level]}</span>
            </button>
          ))}
        </div>
      </div>

      {visible.length === 0 ? (
        <p className="lc-analysis-note">{t('analysis.p2.empty')}</p>
      ) : (
        <div className="lc-an-p2-grid">
          <div className="lc-an-p2-list" role="list" aria-label={t('analysis.findings')}>
            {groups.map((group) => {
              const first = group.items[0]
              const groupSelected = active !== null && group.items.some(item => item.key === active.key)
              const stepSpan = group.items.length === 1
                ? t('analysis.findingStep', { n: first.step ?? first.seq })
                : `${t('analysis.findingStep', { n: first.step ?? first.seq })} – #${group.items.at(-1)?.step ?? group.items.at(-1)?.seq}`
              return (
                <div key={group.kind} role="listitem" className={'lc-an-group' + (groupSelected ? ' lc-an-group-on' : '')}>
                  <button type="button" className="lc-an-group-head"
                    onClick={() => { onSelectKey(first.key) }}>
                    <span className={`lc-an-sev-pill lc-an-sev-${group.severity}`}>{t(`analysis.p2.sev.${group.severity}`)}</span>
                    <strong>{t(`analysis.finding.${group.kind}`)}</strong>
                    {group.items.length > 1 && <span className="lc-an-group-x">×{group.items.length}</span>}
                    <span className="lc-analysis-detail lc-an-group-span">{stepSpan}</span>
                  </button>
                  {group.items.length > 1 && groupSelected && (
                    <div className="lc-an-group-chips">
                      {group.items.map(item => (
                        <button key={item.key} type="button"
                          className={'lc-an-step-chip' + (active.key === item.key ? ' lc-an-step-chip-on' : '')}
                          onClick={() => { onSelectKey(item.key) }}>
                          #{item.step ?? item.seq}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )
            })}
          </div>

          {active !== null && (
            <div className="lc-an-evidence" data-testid="analysis-evidence-preview">
              <div className="lc-an-ev-head">
                <div>
                  <h3>{t('analysis.p2.previewTitle', { n: active.step ?? active.seq })}</h3>
                  <span className="lc-analysis-detail">{t(`analysis.finding.${active.kind}`)}</span>
                </div>
                <div className="lc-an-finding-actions">
                  <button type="button" className="lc-analysis-action lc-an-btn-primary"
                    onClick={() => { onJumpEvidence(active, visible) }}>
                    {t('analysis.p2.locateContext')} ↗
                  </button>
                  {onAskFinding?.(active)}
                </div>
              </div>
              {active.errorSnippet !== undefined && (
                <pre className="lc-an-code lc-an-code-err">{active.errorSnippet}</pre>
              )}
              {active.snippet !== undefined && (
                <pre className="lc-an-code">{active.snippet}</pre>
              )}
              {active.snippet === undefined && active.errorSnippet === undefined && (
                <p className="lc-analysis-note">{t('analysis.p2.noExcerpt')}</p>
              )}
              <div className="lc-an-ev-tags">
                {active.interactionIndex !== undefined && (
                  <span className="lc-analysis-badge">{t('analysis.p2.interTag', { n: active.interactionIndex })}</span>
                )}
                {active.reasoningTokens !== undefined && active.reasoningTokens > 0 && (
                  <span className="lc-analysis-badge">{t('tokens.thinking')} {fmt(active.reasoningTokens)}</span>
                )}
                {typeof active.repeatRate === 'number' && (
                  <span className="lc-analysis-badge">{t('analysis.stepRepeat')} {fmtShare(active.repeatRate, 1)}</span>
                )}
                {active.tools.slice(0, 3).map(tool => (
                  <span key={tool} className="lc-analysis-badge">{tool}</span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
