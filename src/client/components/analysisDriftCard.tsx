import { useMemo, useState, type ReactElement } from 'react'
import type { SkillAnalysis, TaskFlowAnalysis } from '../../shared/analysis'
import { stageDistributionOf, type EnrichedFinding } from '../analysisModel'
import { fmt, fmtDuration, fmtShare } from '../format'
import type { Translate } from '../i18n'
import { asRecord } from '../wire'

interface AnalysisDriftCardProps {
  data: TaskFlowAnalysis
  driftFindings: readonly EnrichedFinding[]
  onJumpEvidence: (finding: EnrichedFinding, queue: readonly EnrichedFinding[]) => void
  onJumpStep: (seq: number, label: string) => void
  onAskFinding?: (finding: EnrichedFinding) => ReactElement
  t: Translate
}

export function AnalysisDriftCard({
  data, driftFindings, onJumpEvidence, onJumpStep, onAskFinding, t,
}: AnalysisDriftCardProps): ReactElement {
  const [mode, setMode] = useState<'time' | 'tokens'>('tokens')
  const stages = useMemo(() => stageDistributionOf(data, mode), [data, mode])
  const topTransitions = useMemo(() => (
    [...data.transitions].sort((a, b) => b.count - a.count).slice(0, 6)
  ), [data.transitions])

  return (
    <section className="lc-card lc-analysis-card lc-an-full" data-analysis-part="taskFlow">
      <div className="lc-an-card-head">
        <h2>{t('analysis.p4.title')}</h2>
        <div className="lc-gran" role="group" aria-label={t('analysis.p4.modeLabel')}>
          <button type="button" className={'lc-gran-btn' + (mode === 'time' ? ' lc-gran-on' : '')}
            aria-pressed={mode === 'time'} onClick={() => { setMode('time') }}>
            {t('analysis.p4.byTime')}
          </button>
          <button type="button" className={'lc-gran-btn' + (mode === 'tokens' ? ' lc-gran-on' : '')}
            aria-pressed={mode === 'tokens'} onClick={() => { setMode('tokens') }}>
            {t('analysis.p4.byTokens')}
          </button>
        </div>
      </div>

      {data.taskCount === 0 && data.phaseCount === 0 ? (
        <p className="lc-analysis-note">{t('analysis.empty.taskFlow')}</p>
      ) : (
        <div className="lc-analysis-content">
          {stages.length > 0 && (
            <>
              <div className="lc-an-stack-bar" role="img" aria-label={t('analysis.phasePath')}>
                {stages.map(s => (
                  <span key={s.phase} className="lc-an-stack-seg"
                    style={{ width: `${Math.max(3, s.share * 100)}%`, background: s.color }}
                    title={`${t(`analysis.phase.${s.phase}`)} ${fmtShare(s.share, 1)}`} />
                ))}
              </div>
              <div className="lc-an-legend">
                {stages.map(s => (
                  <span key={s.phase} className="lc-an-legend-item">
                    <span className="lc-an-dot" style={{ background: s.color }} />
                    <span>{t(`analysis.phase.${s.phase}`)}</span>
                    <strong>{fmtShare(s.share, 1)}</strong>
                  </span>
                ))}
              </div>
            </>
          )}

          <div className="lc-an-p4-split">
            <div>
              <h3>{t('analysis.p4.deviations', { n: driftFindings.length })}</h3>
              {driftFindings.length === 0 ? (
                <p className="lc-analysis-note">{t('analysis.p4.noDeviations')}</p>
              ) : (
                <ul className="lc-analysis-list">
                  {driftFindings.map(item => (
                    <li key={item.key} className="lc-analysis-row">
                      <div>
                        <span className={`lc-an-sev-pill lc-an-sev-${item.severity}`}>{t(`analysis.p2.sev.${item.severity}`)}</span>{' '}
                        <strong>{t(`analysis.finding.${item.kind}`)}</strong>
                        <div className="lc-analysis-detail">
                          {t('analysis.findingStep', { n: item.step ?? item.seq })}
                          {item.snippet !== undefined ? ` · ${item.snippet.slice(0, 72)}` : ''}
                        </div>
                      </div>
                      <div className="lc-an-fleet-actions">
                        <button type="button" className="lc-analysis-action"
                          onClick={() => { onJumpEvidence(item, driftFindings) }}>
                          {t('analysis.p2.locateContext')} ↗
                        </button>
                        {onAskFinding?.(item)}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              <h3>{t('analysis.p4.hotTransitions')}</h3>
              {topTransitions.length === 0 ? (
                <p className="lc-analysis-note">{t('analysis.empty')}</p>
              ) : (
                <ul className="lc-analysis-list">
                  {topTransitions.map((edge) => {
                    const isRework = (edge.from === 'verify' && edge.to === 'fix') || (edge.from === 'deliver' && edge.to === 'fix')
                    return (
                      <li key={`${edge.from}/${edge.to}`} className="lc-analysis-row">
                        <span>{t(`analysis.phase.${edge.from}`)} → {t(`analysis.phase.${edge.to}`)}</span>
                        <span className="lc-an-edge-right">
                          <strong>×{fmt(edge.count)}</strong>
                          {isRework && <span className="lc-an-sev-pill lc-an-sev-rework">{t('analysis.finding.rework-loop')}</span>}
                        </span>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          </div>

          {data.tasks.length > 0 && (
            <div>
              <h3>{t('analysis.tasks')}</h3>
              <ul className="lc-analysis-list">
                {data.tasks.map(task => (
                  <li key={task.id} className="lc-analysis-row">
                    <div>
                      <strong>{task.title}</strong>
                      <div className="lc-analysis-detail">
                        {[
                          t(`analysis.task.${task.status}`),
                          fmtDuration(task.elapsedMs),
                          t('fleet.pulse.laneTokens', { n: fmt(task.tokens) }),
                          t('agents.steps', { n: fmt(task.steps) }),
                        ].join(' · ')}
                      </div>
                    </div>
                    <button type="button" className="lc-analysis-action"
                      onClick={() => { onJumpStep(task.startSeq ?? task.createdSeq, task.title) }}>
                      {t('analysis.jump')}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  )
}

const ratioFmt = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 3 })

function pct(n: unknown): string {
  return typeof n === 'number' ? fmtShare(n, 1) : '—'
}

export function AnalysisSkillsPanel({
  data, t, onJumpStep,
}: {
  data: SkillAnalysis
  t: Translate
  onJumpStep: (seq: number, label: string) => void
}): ReactElement {
  return (
    <section className="lc-card lc-analysis-card lc-an-full" data-analysis-part="skills">
      <div className="lc-an-card-head">
        <h2>{t('analysis.card.skills')}</h2>
      </div>
      {data.distinctSkills === 0 ? (
        <p className="lc-analysis-note">{t('analysis.empty.skills')}</p>
      ) : (
        <div className="lc-analysis-content">
          <dl className="lc-analysis-metrics">
            <div><dt>{t('panel.skills')}</dt><dd>{fmt(data.distinctSkills)}</dd></div>
            <div><dt>{t('analysis.loads')}</dt><dd>{fmt(data.loads)}</dd></div>
            <div><dt>{t('analysis.reloads')}</dt><dd>{fmt(data.reloadsAfterCompaction)}</dd></div>
            <div><dt>{t('analysis.residency')}</dt><dd>{fmt(data.residencyTokens)}</dd></div>
          </dl>
          <ul className="lc-analysis-list">
            {data.rows.map(row => (
              <li key={row.name} className="lc-analysis-row">
                <div>
                  <strong>{row.name}</strong>
                  <div className="lc-analysis-detail">
                    {[
                      t(`analysis.skill.${row.utilization}`),
                      t('analysis.skillResidency', { n: fmt(row.residencyTokens) }),
                      t('analysis.skillRoi', { n: typeof row.roi === 'number' && Number.isFinite(row.roi) ? ratioFmt.format(row.roi) : '—' }),
                      t('analysis.toolSuccess', { before: pct(asRecord(row.before)?.rate), after: pct(asRecord(row.after)?.rate) }),
                    ].join(' · ')}
                  </div>
                </div>
                <button type="button" className="lc-analysis-action"
                  onClick={() => { onJumpStep(row.loadedSeq, row.name) }}>
                  {t('analysis.jump')}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}
