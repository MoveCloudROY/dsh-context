import type { ReactElement, ReactNode } from 'react'
import type { AnalysisPart, CotAnalysis, DelegationAnalysis, SessionAnalysisResponse, SkillAnalysis, TaskFlowAnalysis } from '../../shared/analysis'
import { useAnalysisPart } from '../analysisSource'
import { fmt, fmtDuration, fmtShare } from '../format'
import type { Translate } from '../i18n'
import { asRecord } from '../wire'
import { SkeletonRows } from './skeleton'
import { useLazyMount } from './useLazyMount'

type Parts = Required<SessionAnalysisResponse['parts']>

interface CardContext {
  t: Translate
  jump: (seq: number) => void
}

type Metric = readonly [label: string, value: ReactNode]

function Metrics({ items }: { items: readonly Metric[] }): ReactElement {
  return <dl className="lc-analysis-metrics">{items.map(([label, value]) => (
    <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
  ))}</dl>
}

function Row({ title, details, seq, t, jump }: CardContext & {
  title: string
  details?: readonly string[]
  seq: number
}): ReactElement {
  return <li className="lc-analysis-row">
    <div><strong>{title}</strong>{details !== undefined && <div className="lc-analysis-detail">{details.join(' · ')}</div>}</div>
    {Number.isSafeInteger(seq) && <button type="button" className="lc-analysis-action" onClick={() => { jump(seq) }}>
      {t('analysis.jump')}
    </button>}
  </li>
}

type Finding = { kind: string; seq: number; step?: number; detail?: string }

function Findings({ items, ...ctx }: CardContext & { items: readonly Finding[] }): ReactElement | null {
  if (items.length === 0) return null
  return <div>
    <h3>{ctx.t('analysis.findings')}</h3>
    <ul className="lc-analysis-list lc-analysis-findings">{items.map(({ kind, seq, step, detail }, index) => {
      const position = step ?? seq
      const details = Number.isSafeInteger(position) ? [ctx.t('analysis.findingStep', { n: position })] : []
      if (detail !== undefined) details.push(detail)
      return <Row key={`${seq}/${kind}/${index}`} {...ctx} seq={seq} title={ctx.t(`analysis.finding.${kind}`)}
        details={details.length === 0 ? undefined : details} />
    })}</ul>
  </div>
}

const ratioFormat = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 3 })

function ratio(n: number | null | undefined): string {
  return typeof n === 'number' && Number.isFinite(n) ? ratioFormat.format(n) : '—'
}

function percent(n: unknown): string {
  return typeof n === 'number' ? fmtShare(n, 1) : '—'
}

function CotCard({ data, ...ctx }: CardContext & { data: CotAnalysis }): ReactElement {
  const { t } = ctx
  const fidelity = data.cotFidelity
  return <>
    <div><span className={`lc-analysis-badge lc-analysis-fidelity-${fidelity}`}>{t(`analysis.fidelity.${fidelity}`)}</span></div>
    {fidelity === 'none' ? <p className="lc-analysis-note">{t('analysis.cotUnavailable')}</p> : <>
      <Metrics items={[
        [t('tokens.thinking'), fidelity === 'plaintext' || data.reasoningTokens > 0 ? fmt(data.reasoningTokens) : '—'],
        [t('analysis.reasoningRatio'), ratio(data.reasoningToAnswerRatio)],
        [t('analysis.reasoningPerCall'), ratio(data.reasoningPerToolCall)],
        [t('analysis.planAlignment'), percent(data.planAlignmentRate)],
        [t('analysis.errorRecovery'), percent(data.errorRecoveryRate)],
        [t('analysis.compactionForgetting'), percent(data.compactionForgettingRate)],
        [t('analysis.stepRepeat'), percent(data.withinStepRepeatRate)],
        [t('analysis.adjacentRepeat'), percent(data.adjacentStepRepeatRate)],
      ]} />
      <Findings {...ctx} items={data.findings} />
    </>}
  </>
}

function SkillsCard({ data, ...ctx }: CardContext & { data: SkillAnalysis }): ReactElement {
  const { t } = ctx
  if (data.distinctSkills === 0) return <p className="lc-analysis-note">{t('analysis.empty.skills')}</p>
  return <>
    <Metrics items={[
      [t('panel.skills'), fmt(data.distinctSkills)], [t('analysis.loads'), fmt(data.loads)],
      [t('analysis.reloads'), fmt(data.reloadsAfterCompaction)], [t('analysis.residency'), fmt(data.residencyTokens)],
    ]} />
    <ul className="lc-analysis-list">{data.rows.map(row => (
      <Row key={row.name} {...ctx} seq={row.loadedSeq} title={row.name} details={[
        t(`analysis.skill.${row.utilization}`), t('analysis.skillResidency', { n: fmt(row.residencyTokens) }),
        t('analysis.skillRoi', { n: ratio(row.roi) }),
        t('analysis.toolSuccess', { before: percent(asRecord(row.before)?.rate), after: percent(asRecord(row.after)?.rate) }),
      ]} />
    ))}</ul>
    <Findings {...ctx} items={data.findings.map(finding => ({ kind: finding.kind, seq: finding.loadedSeq, detail: finding.name }))} />
  </>
}

function TaskFlowCard({ data, ...ctx }: CardContext & { data: TaskFlowAnalysis }): ReactElement {
  const { t } = ctx
  if (data.taskCount === 0 && data.phaseCount === 0) return <p className="lc-analysis-note">{t('analysis.empty.taskFlow')}</p>
  return <>
    <Metrics items={[
      [t('analysis.tasks'), fmt(data.taskCount)], [t('analysis.phaseRuns'), fmt(data.phaseCount)],
      [t('analysis.finding.rework-loop'), fmt(data.reworkCycles)],
    ]} />
    {data.phases.length > 0 && <div>
      <h3>{t('analysis.phasePath')}</h3>
      <ol className="lc-analysis-path">{data.phases.map(phase => <li key={phase.startSeq}>
        <span className="lc-analysis-badge">{t(`analysis.phase.${phase.phase}`)}</span>
      </li>)}</ol>
    </div>}
    {data.transitions.length > 0 && <div>
      <h3>{t('analysis.transitions')}</h3>
      <ul className="lc-analysis-edges">{data.transitions.map(edge => <li key={`${edge.from}/${edge.to}`}>
        {t(`analysis.phase.${edge.from}`)} → {t(`analysis.phase.${edge.to}`)} <strong>×{fmt(edge.count)}</strong>
      </li>)}</ul>
    </div>}
    {data.tasks.length > 0 && <div>
      <h3>{t('analysis.tasks')}</h3>
      <ul className="lc-analysis-list">{data.tasks.map(task => <Row key={task.id} {...ctx} seq={task.startSeq ?? task.createdSeq}
        title={task.title} details={[
          t(`analysis.task.${task.status}`), fmtDuration(task.elapsedMs),
          t('fleet.pulse.laneTokens', { n: fmt(task.tokens) }), t('agents.steps', { n: fmt(task.steps) }),
        ]} />)}</ul>
    </div>}
    <Findings {...ctx} items={data.findings} />
  </>
}

function DelegationCard({ data, ...ctx }: CardContext & { data: DelegationAnalysis }): ReactElement {
  const { t } = ctx
  if (data.branchCount === 0) return <p className="lc-analysis-note">{t('analysis.empty.delegation')}</p>
  return <>
    <Metrics items={[
      [t('analysis.branches'), fmt(data.branchCount)], [t('analysis.peak'), fmt(data.peakConcurrency)],
      [t('analysis.wait'), fmtDuration(data.serialWaitMs)], [t('analysis.overlap'), percent(data.overlapRate)],
      [t('analysis.reviewLoops'), `${fmt(data.completedReviewLoopCount)} / ${fmt(data.reviewLoopCount)}`],
    ]} />
    <ul className="lc-analysis-list">{data.branches.map((branch, index) => (
      <Row key={`${branch.dispatchSeq}/${index}`} {...ctx} seq={branch.dispatchSeq}
        title={branch.label ?? branch.childId ?? t('fleet.role.subagent')} details={[
          t(`analysis.task.${branch.status}`), fmtDuration(branch.durationMs ?? 0),
          t('analysis.repeatExploration', { n: percent(branch.repeatedExplorationRate) }),
          t('analysis.briefOutput', { n: ratio(branch.briefToOutputRatio) }),
        ]} />
    ))}</ul>
    {data.reviewLoops.length > 0 && <div>
      <h3>{t('analysis.reviewLoops')}</h3>
      <ul className="lc-analysis-list">{data.reviewLoops.map((loop, index) => (
        <Row key={`${loop.fixSeq}/${index}`} {...ctx} seq={loop.fixSeq}
          title={t(loop.recheckSeq === undefined ? 'analysis.reviewPending' : 'analysis.reviewComplete')}
          details={[fmtDuration(loop.marginalMs ?? 0), t('fleet.pulse.laneTokens', { n: fmt(loop.marginalTokens) })]} />
      ))}</ul>
    </div>}
    <Findings {...ctx} items={data.findings.map(finding => ({ kind: finding.kind, seq: finding.dispatchSeq, detail: finding.childId }))} />
  </>
}

function makeCard<P extends AnalysisPart>(part: P, Body: (props: CardContext & { data: Parts[P] }) => ReactElement) {
  return function AnalysisCard({ sessionId, ...ctx }: CardContext & { sessionId: string }): ReactElement {
    const [ref, mounted] = useLazyMount()
    const { data, loading, error, retry } = useAnalysisPart(sessionId, part, mounted)
    return <section className="lc-card lc-analysis-card" ref={ref} data-analysis-part={part}>
      <h2>{ctx.t(`analysis.card.${part}`)}</h2>
      <div className="lc-analysis-content">
        {error ? <div role="alert" className="lc-analysis-status">
          <span>{ctx.t('analysis.loadFailed')}</span>
          <button type="button" className="lc-analysis-action" onClick={retry}>{ctx.t('error.retry')}</button>
        </div> : !mounted || loading ? <div role="status" aria-busy="true" aria-label={ctx.t('analysis.loading')}>
          <SkeletonRows rows={5} />
        </div> : data === null ? <p className="lc-analysis-note">{ctx.t('analysis.empty')}</p>
          : <Body {...ctx} data={data} />}
      </div>
    </section>
  }
}

export const analysisCards = {
  cot: makeCard('cot', CotCard),
  skills: makeCard('skills', SkillsCard),
  taskFlow: makeCard('taskFlow', TaskFlowCard),
  delegation: makeCard('delegation', DelegationCard),
}
