import { useMemo, useState, type ReactElement } from 'react'
import type { DelegationAnalysis, DelegationBranch } from '../../shared/analysis'
import {
  averageRepeatExploration, branchToneOf, buildFleetGantt, filterFleetBranches,
  type FleetFilter, type FleetSort,
} from '../analysisModel'
import { fmt, fmtDuration, fmtShare } from '../format'
import type { Translate } from '../i18n'

interface AnalysisFleetCardProps {
  data: DelegationAnalysis
  t: Translate
  onJumpStep: (seq: number, label: string) => void
  onOpenSession?: (sessionId: string, title?: string) => void
}

function harnessBadge(branch: DelegationBranch): string {
  const kind = branch.harness ?? branch.source
  if (kind === 'codex') return 'Codex'
  if (kind === 'claude') return 'Claude'
  if (kind === 'antigravity') return 'Antigravity'
  if (kind === 'paseo') return 'Paseo'
  return 'DSH'
}

function displayTitle(branch: DelegationBranch, t: Translate): string {
  if (branch.label !== undefined && branch.label.trim() !== '') return branch.label
  if (branch.childId !== undefined) {
    const tail = branch.childId.split(':').at(-1) as string
    return tail.length > 24 ? `${tail.slice(0, 12)}…${tail.slice(-8)}` : tail
  }
  return t('fleet.role.subagent')
}

export function AnalysisFleetCard({ data, t, onJumpStep, onOpenSession }: AnalysisFleetCardProps): ReactElement {
  const [filter, setFilter] = useState<FleetFilter>('all')
  const [sort, setSort] = useState<FleetSort>('waste')
  const [query, setQuery] = useState('')

  const avgRepeat = useMemo(() => averageRepeatExploration(data.branches), [data.branches])
  const gantt = useMemo(() => buildFleetGantt(data), [data])
  const filtered = useMemo(() => filterFleetBranches(data.branches, filter, query, sort), [data.branches, filter, query, sort])

  const counts = useMemo(() => {
    let repeat = 0
    let waste = 0
    let failed = 0
    for (const b of data.branches) {
      if ((b.repeatedExplorationRate ?? 0) >= 0.25) repeat++
      const tone = branchToneOf(b)
      if (tone === 'warn' || tone === 'bad') waste++
      if (b.status === 'failed') failed++
    }
    return { all: data.branches.length, repeat, waste, failed }
  }, [data.branches])

  const totalTokens = useMemo(() => {
    let sum = 0
    for (const b of data.branches) sum += b.childTokens ?? 0
    return sum
  }, [data.branches])

  const curvePath = useMemo(() => {
    if (data.concurrency.length < 2 || gantt.maxTime <= gantt.minTime) return ''
    const span = gantt.maxTime - gantt.minTime
    const maxY = Math.max(1, data.peakConcurrency)
    const pts = data.concurrency.map((sample) => {
      const x = Math.max(0, Math.min(100, ((sample.time - gantt.minTime) / span) * 100))
      const y = 36 - (sample.active / maxY) * 30
      return `${x.toFixed(2)},${y.toFixed(2)}`
    })
    return `M ${pts.join(' L ')}`
  }, [data.concurrency, data.peakConcurrency, gantt.minTime, gantt.maxTime])

  const coverageText = data.totalChildCount !== undefined && data.analyzedChildCount !== undefined
    ? t('analysis.p3.coverage', { done: fmt(data.analyzedChildCount), total: fmt(data.totalChildCount) })
    : null

  return (
    <section className="lc-card lc-analysis-card lc-an-full" data-analysis-part="delegation">
      <div className="lc-an-card-head">
        <h2>{t('analysis.p3.title')}</h2>
        {coverageText !== null && <span className="lc-analysis-badge">{coverageText}</span>}
      </div>

      {data.branchCount === 0 ? (
        <p className="lc-analysis-note">{t('analysis.empty.delegation')}</p>
      ) : (
        <div className="lc-analysis-content">
          <dl className="lc-analysis-metrics lc-an-kpi6">
            <div><dt>{t('analysis.branches')}</dt><dd>{fmt(data.branchCount)}</dd></div>
            <div><dt>{t('analysis.peak')}</dt><dd>{fmt(data.peakConcurrency)}</dd></div>
            <div><dt>{t('analysis.overlap')}</dt><dd>{fmtShare(data.overlapRate, 0)}</dd></div>
            <div>
              <dt>{t('analysis.wait')}</dt>
              <dd className={data.serialWaitMs >= 60_000 ? 'lc-an-tone-warn' : undefined}>{fmtDuration(data.serialWaitMs)}</dd>
            </div>
            <div>
              <dt>{t('analysis.p3.avgRepeat')}</dt>
              <dd className={avgRepeat !== null && avgRepeat >= 0.25 ? 'lc-an-tone-warn' : undefined}>
                {avgRepeat === null ? '—' : fmtShare(avgRepeat, 0)}
              </dd>
            </div>
            <div><dt>{t('analysis.p3.childTokens')}</dt><dd>{totalTokens > 0 ? fmt(totalTokens) : '—'}</dd></div>
          </dl>

          {gantt.lanes > 0 && (
            <div className="lc-an-gantt-wrap">
              <div className="lc-an-gantt-legend">
                <span><i className="lc-an-dot lc-an-bg-good" />{t('analysis.p3.tone.good')}</span>
                <span><i className="lc-an-dot lc-an-bg-warn" />{t('analysis.p3.tone.warn')}</span>
                <span><i className="lc-an-dot lc-an-bg-bad" />{t('analysis.p3.tone.bad')}</span>
                <span><i className="lc-an-dot lc-an-bg-gap" />{t('analysis.p3.serialGap')}</span>
              </div>
              {curvePath !== '' && (
                <svg className="lc-an-curve" viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true">
                  <path d={curvePath} fill="none" stroke="var(--dsw-alias-brand-primary, #0d9488)" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
                </svg>
              )}
              <div className="lc-an-gantt" role="img" aria-label={t('analysis.p3.title')}>
                {gantt.gaps.map((gap, i) => (
                  <div key={`gap-${i}`} className="lc-an-gantt-gap"
                    style={{ left: `${gap.startPct}%`, width: `${gap.widthPct}%` }}
                    title={`${t('analysis.p3.serialGap')}: ${fmtDuration(gap.durationMs)}`} />
                ))}
                {Array.from({ length: gantt.lanes }, (_, lane) => (
                  <div key={lane} className="lc-an-gantt-lane">
                    {gantt.bars.filter(bar => bar.lane === lane).map(bar => (
                      <button key={`${bar.branch.dispatchSeq}/${bar.index}`} type="button"
                        className={`lc-an-gantt-bar lc-an-bg-${bar.tone}`}
                        style={{ left: `${bar.startPct}%`, width: `${bar.widthPct}%` }}
                        title={`${displayTitle(bar.branch, t)} · ${fmtDuration(bar.branch.durationMs ?? 0)}`}
                        onClick={() => { onJumpStep(bar.branch.dispatchSeq, displayTitle(bar.branch, t)) }} />
                    ))}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="lc-an-toolbar">
            <input type="search" className="lc-an-input lc-an-input-search" value={query}
              placeholder={t('analysis.p3.searchPh')} aria-label={t('analysis.p3.searchPh')}
              onChange={(e) => { setQuery(e.target.value) }} />
            <div className="lc-gran" role="group" aria-label={t('analysis.p3.filterLabel')}>
              {(['all', 'repeat', 'waste', 'failed'] as const).map(f => (
                <button key={f} type="button"
                  className={'lc-gran-btn' + (filter === f ? ' lc-gran-on' : '')}
                  aria-pressed={filter === f}
                  onClick={() => { setFilter(f) }}>
                  {t(`analysis.p3.filter.${f}`)} <span className="lc-an-count">{counts[f]}</span>
                </button>
              ))}
            </div>
            <select className="lc-an-select" aria-label={t('analysis.p3.sortLabel')}
              value={sort} onChange={(e) => { setSort(e.target.value as FleetSort) }}>
              <option value="waste">{t('analysis.p3.sort.waste')}</option>
              <option value="tokens">{t('analysis.p3.sort.tokens')}</option>
              <option value="duration">{t('analysis.p3.sort.duration')}</option>
              <option value="repeat">{t('analysis.p3.sort.repeat')}</option>
            </select>
          </div>

          {filtered.length === 0 ? (
            <p className="lc-analysis-note">{t('analysis.p3.noMatches')}</p>
          ) : (
            <ul className="lc-analysis-list lc-an-fleet-list">
              {filtered.map((branch, idx) => {
                const title = displayTitle(branch, t)
                const tone = branchToneOf(branch)
                const rep = branch.repeatedExplorationRate
                return (
                  <li key={`${branch.dispatchSeq}/${idx}`} className="lc-analysis-row lc-an-fleet-row">
                    <div className="lc-an-fleet-main">
                      <div className="lc-an-fleet-title">
                        <strong>{title}</strong>
                        <span className="lc-analysis-badge">{harnessBadge(branch)}</span>
                        <span className={`lc-an-sev-pill lc-an-sev-${tone === 'bad' ? 'high' : tone === 'warn' ? 'rework' : 'low'}`}>
                          {t(`analysis.task.${branch.status}`)}
                        </span>
                      </div>
                      <div className="lc-analysis-detail">
                        {fmtDuration(branch.durationMs ?? 0)}
                        {branch.childTokens !== undefined && branch.childTokens > 0 ? ` · ${fmt(branch.childTokens)} tok` : ''}
                        {rep !== undefined ? ` · ${t('analysis.repeatExploration', { n: fmtShare(rep, 0) })}` : ''}
                      </div>
                    </div>
                    {rep !== undefined && (
                      <div className="lc-an-rep-meter" aria-hidden="true">
                        <span className="lc-an-mini-track">
                          <span className={`lc-an-mini-fill lc-an-bg-${rep >= 0.4 ? 'bad' : rep >= 0.25 ? 'warn' : 'good'}`}
                            style={{ width: `${Math.min(100, Math.max(4, Math.round(rep * 100)))}%` }} />
                        </span>
                        <span className="lc-an-num">{fmtShare(rep, 0)}</span>
                      </div>
                    )}
                    <div className="lc-an-fleet-actions">
                      <button type="button" className="lc-analysis-action"
                        onClick={() => { onJumpStep(branch.dispatchSeq, title) }}>
                        {t('analysis.p3.dispatchStep')}
                      </button>
                      {branch.childId !== undefined && onOpenSession !== undefined && (
                        <button type="button" className="lc-analysis-action"
                          onClick={() => { onOpenSession(branch.childId as string, title) }}>
                          {t('analysis.p3.openChild')} ↗
                        </button>
                      )}
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}
    </section>
  )
}
