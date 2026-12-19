import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { formatAgentBrief, quoteSummaryOf, type AgentBriefTarget } from '../../shared/agentBrief'
import type { AnalysisPart } from '../../shared/analysis'
import { AgentDockContext, useAgentDock, useAgentDockController } from '../agentDock'
import { agentRowOf, sessionsFaceOf } from '../agentTree'
import { enrichLoopFindings, healthSummaryOf, stageDistributionOf, type EnrichedFinding, type FindingSeverity } from '../analysisModel'
import { useAnalysisBundle, useAnalysisPart, useSemanticAi } from '../analysisSource'
import { fmt, fmtShare } from '../format'
import type { Translate } from '../i18n'
import { asRecord, openSessionVia, seatKeyOf, seatOf, unsupportedOf, type ClientCtx, type SessionStandardProps } from '../services'
import type { ContextSettings } from '../settings'
import {
  activateViewTab, openContextSidebar, requestContextFocus, setAnalysisReturn, takeAnalysisRestore,
  type AnalysisReturnItem, type AnalysisSubView,
} from '../viewFocus'
import type { ViewKit } from '../viewkit'
import { AnalysisDriftCard, AnalysisSkillsPanel } from './analysisDriftCard'
import { AnalysisFleetCard } from './analysisFleetCard'
import { AnalysisLoopsCard } from './analysisLoopsCard'
import { AnalysisSemanticsCard } from './analysisSemanticsCard'
import { AgentDockPanel, AgentDockToggleButton } from './agentDock'
import { AskAgentButton, briefLabelsOf, type AgentFindingBrief } from './askAgentButton'
import { ANALYSIS_AGENT_CHAT_SLOT } from './embeddedAgentChat'
import { makeErrorBoundary } from './errorBoundary'
import { LoadingLane, SkeletonRows } from './skeleton'
import { makeUpgradeGate } from './upgradeGate'
import { useConversationSurface } from './useConversationSurface'

interface AnalysisAgent {
  ctx: ClientCtx
  settings: ContextSettings
  title?: string
  cwd?: string
  source?: string
  preferSidebar?: boolean
}

interface AnalysisViewProps {
  sessionId: string
  t: Translate
  onJump: () => void
  onOpenSession?: (sessionId: string, title?: string) => void
  agent?: AnalysisAgent
}

const noProjection = (): undefined => undefined

function selectAnalysisGate(value: unknown): unknown {
  const timeline = asRecord(value)
  return timeline === null ? undefined : timeline.unsupported ?? null
}

const PARENT_PARTS: readonly AnalysisPart[] = ['cot', 'semantics', 'taskFlow', 'skills']

/* v8 ignore start */
function scrollParentOf(node: HTMLElement | null): HTMLElement | null {
  let cur = node?.parentElement ?? null
  while (cur !== null) {
    if (cur.hasAttribute('data-conversation-scroll')) return cur
    cur = cur.parentElement
  }
  return node?.parentElement ?? null
}

function readScrollTop(node: HTMLElement | null): number {
  return scrollParentOf(node)?.scrollTop ?? 0
}

function writeScrollTop(node: HTMLElement | null, top: number): void {
  const parent = scrollParentOf(node)
  if (parent !== null) parent.scrollTop = top
}
/* v8 ignore stop */

export function AnalysisView({ sessionId, t, onJump, onOpenSession, agent }: AnalysisViewProps): ReactElement {
  const ref = useRef<HTMLElement>(null)
  const dock = useAgentDock()
  useConversationSurface(ref)

  const [subView, setSubView] = useState<AnalysisSubView>('overview')
  const [severity, setSeverity] = useState<'all' | FindingSeverity>('all')
  const [selectedInteraction, setSelectedInteraction] = useState<number | null>(null)
  const [selectedFindingKey, setSelectedFindingKey] = useState<string | null>(null)
  const restoreScrollRef = useRef<number | null>(null)

  const { parts, loading, error, retry } = useAnalysisBundle(sessionId, true, PARENT_PARTS)
  const fleet = useAnalysisPart(sessionId, 'delegation', true)
  const ai = useSemanticAi(sessionId)

  useEffect(() => {
    const restored = takeAnalysisRestore(sessionId)
    if (restored !== null) {
      setSubView(restored.subView)
      setSeverity(restored.severity as 'all' | FindingSeverity)
      setSelectedInteraction(restored.interactionIndex)
      setSelectedFindingKey(restored.selectedFindingKey)
      restoreScrollRef.current = restored.scrollTop
    } else {
      setSubView('overview')
      setSeverity('all')
      setSelectedInteraction(null)
      setSelectedFindingKey(null)
      restoreScrollRef.current = null
    }
  }, [sessionId])

  useEffect(() => {
    if (loading || restoreScrollRef.current === null) return
    const target = restoreScrollRef.current
    restoreScrollRef.current = null
    writeScrollTop(ref.current, target)
  }, [loading, subView])

  const cot = parts?.cot
  const semantics = parts?.semantics
  const taskFlow = parts?.taskFlow
  const delegation = fleet.data ?? undefined
  const skills = parts?.skills

  const loopFindings = useMemo(() => enrichLoopFindings(cot, taskFlow, semantics), [cot, taskFlow, semantics])
  const driftFindings = useMemo(() => (
    loopFindings.filter(item => item.kind === 'plan-drift' || item.kind === 'unverified-changes' || item.kind === 'rework-loop' || item.kind === 'context-growth')
  ), [loopFindings])
  const health = useMemo(() => healthSummaryOf(semantics, cot, delegation, taskFlow), [semantics, cot, delegation, taskFlow])
  const previewStages = useMemo(() => (taskFlow === undefined ? [] : stageDistributionOf(taskFlow, 'tokens')), [taskFlow])

  const identity = (): { sessionId: string; title?: string; source?: string } => ({
    sessionId, title: agent?.title, source: agent?.source,
  })
  const askFinding = agent === undefined ? undefined : (target: () => AgentFindingBrief): ReactElement => (
    <AskAgentButton {...agent} t={t} sourceSessionId={sessionId} compact
      label={t('agent.askFinding')} title={t('agent.askFindingTip')}
      target={() => ({ kind: 'finding', ...identity(), ...target() })} />
  )
  const askLoop = askFinding === undefined ? undefined : (finding: EnrichedFinding): ReactElement => askFinding(() => ({
    findingKind: finding.kind,
    findingLabel: t(`analysis.finding.${finding.kind}`),
    seq: finding.seq,
    step: finding.step,
    interactionIndex: finding.interactionIndex,
    severity: t(`analysis.p2.sev.${finding.severity}`),
    detail: [finding.detail, finding.errorSnippet, finding.snippet].filter(Boolean).join(' · '),
  }))

  const currentScrollTop = (): number => readScrollTop(ref.current)
  const clearInteraction = (): void => { setSelectedInteraction(null) }

  const jumpWithReturn = (items: readonly AnalysisReturnItem[], index: number): void => {
    const target = items[index]
    setAnalysisReturn({
      sessionId,
      subView,
      severity,
      interactionIndex: selectedInteraction,
      selectedFindingKey: target.findingKey,
      scrollTop: currentScrollTop(),
      items,
      index,
    })
    requestContextFocus(sessionId, target.seq, 'step', { overview: false })
    onJump()
  }

  const jumpEvidence = (finding: EnrichedFinding, queue: readonly EnrichedFinding[]): void => {
    const items: AnalysisReturnItem[] = queue.map(entry => ({
      seq: entry.seq,
      ...(entry.step === undefined ? {} : { step: entry.step }),
      title: t(`analysis.finding.${entry.kind}`),
      ...(entry.interactionIndex === undefined ? {} : { tag: t('analysis.p2.interTag', { n: entry.interactionIndex }) }),
      findingKey: entry.key,
    }))
    const index = Math.max(0, queue.findIndex(entry => entry.key === finding.key))
    jumpWithReturn(items, index)
  }

  const jumpSingleStep = (seq: number, title: string): void => {
    jumpWithReturn([{ seq, title, findingKey: `step/${seq}` }], 0)
  }

  const pickPulseStep = (seq: number): void => {
    const match = loopFindings.find(item => item.seq === seq)
    if (match !== undefined) {
      setSelectedFindingKey(match.key)
      setSeverity('all')
      if (subView === 'semantics') setSubView('loops')
    } else {
      jumpSingleStep(seq, t('analysis.findingStep', { n: seq }))
    }
  }

  const navItems: { id: AnalysisSubView; label: string; count?: number; muted?: boolean }[] = [
    { id: 'overview', label: t('analysis.nav.overview') },
    { id: 'semantics', label: t('analysis.nav.semantics') },
    { id: 'loops', label: t('analysis.nav.loops'), count: loopFindings.length },
    { id: 'fleet', label: t('analysis.nav.fleet'), count: delegation?.branchCount ?? 0, muted: (delegation?.branchCount ?? 0) === 0 },
    { id: 'drift', label: t('analysis.nav.drift'), count: driftFindings.length },
    { id: 'skills', label: t('analysis.nav.skills'), count: skills?.distinctSkills ?? 0, muted: (skills?.distinctSkills ?? 0) === 0 },
  ]

  return (
    <section className="lc-root lc-analysis" ref={ref} aria-label={t('tab.analysis')}>
      <div className="lc-an-shell">
        <nav className="lc-an-subnav" aria-label={t('analysis.nav.label')}>
          {navItems.map(item => (
            <button key={item.id} type="button"
              className={
                'lc-an-nav-pill'
                + (subView === item.id ? ' lc-an-nav-on' : '')
                + (item.muted === true && subView !== item.id ? ' lc-an-nav-muted' : '')
              }
              aria-pressed={subView === item.id}
              onClick={() => { setSubView(item.id) }}>
              <span>{item.label}</span>
              {item.count !== undefined && <span className="lc-an-nav-count">{fmt(item.count)}</span>}
            </button>
          ))}
          {cot !== undefined && semantics === undefined && (
            <span className={`lc-analysis-badge lc-analysis-fidelity-${cot.cotFidelity}`}>
              {t(`analysis.fidelity.${cot.cotFidelity}`)}
            </span>
          )}
          {agent !== undefined && (
            <AskAgentButton {...agent} t={t} className="lc-agent-session" sourceSessionId={sessionId}
              label={t('agent.ask')} title={t('agent.askSessionTip')} target={() => ({
                kind: 'session',
                ...identity(),
                steps: semantics?.stepCount,
                tokens: semantics?.totalTokens,
                healthSummary: parts === null ? undefined : [
                  t('analysis.health.loopsMeta', { high: fmt(health.highLoopCount) }),
                  ...(taskFlow === undefined ? [] : [t('analysis.health.driftMeta', { cycles: fmt(taskFlow.reworkCycles) })]),
                ].join(' · '),
              })} />
          )}
          {dock !== null && dock.mode === 'fallback' && (dock.open || dock.activeSessionId !== null) && (
            <AgentDockToggleButton dock={dock} t={t} defaultTarget={{ sourceSessionId: sessionId }} />
          )}
        </nav>

        {error ? (
          <section className="lc-card lc-analysis-card">
            <div role="alert" className="lc-analysis-status">
              <span>{t('analysis.loadFailed')}</span>
              <button type="button" className="lc-analysis-action" onClick={retry}>{t('error.retry')}</button>
            </div>
          </section>
        ) : loading ? (
          <section className="lc-card lc-analysis-card" role="status" aria-busy="true" aria-label={t('analysis.loading')}>
            <SkeletonRows rows={6} />
          </section>
        ) : parts === null ? (
          <section className="lc-card lc-analysis-card">
            <p className="lc-analysis-note">{t('analysis.empty')}</p>
          </section>
        ) : (
          <div className="lc-an-stack">
            {subView === 'overview' && (
              <div className="lc-an-health">
                <button type="button" className="lc-card lc-an-kpi" onClick={() => { setSubView('semantics') }}>
                  <span className="lc-an-kpi-label">{t('analysis.health.effective')}</span>
                  <div className="lc-an-kpi-val">
                    <strong>{health.effectiveShare === null ? '—' : fmtShare(health.effectiveShare, 1)}</strong>
                    <span className={`lc-an-pill lc-an-pill-${health.effectiveTone}`}>{t(`analysis.health.tone.${health.effectiveTone}`)}</span>
                  </div>
                  <span className="lc-analysis-detail">
                    {semantics !== undefined && semantics.stepCount > 0
                      ? t('analysis.health.reworkWaste', { n: fmtShare(semantics.reworkWasteShare, 1) })
                      : t('analysis.empty')}
                  </span>
                </button>

                <button type="button" className="lc-card lc-an-kpi" onClick={() => { setSubView('loops') }}>
                  <span className="lc-an-kpi-label">{t('analysis.health.loops')}</span>
                  <div className="lc-an-kpi-val">
                    <strong>{fmt(health.loopCount)}</strong>
                    <span className={`lc-an-pill lc-an-pill-${health.loopTone}`}>{t(`analysis.health.tone.${health.loopTone}`)}</span>
                  </div>
                  <span className="lc-analysis-detail">
                    {t('analysis.health.loopsMeta', { high: fmt(health.highLoopCount) })}
                  </span>
                </button>

                <button type="button" className="lc-card lc-an-kpi" onClick={() => { setSubView('fleet') }}>
                  <span className="lc-an-kpi-label">{t('analysis.health.fleet')}</span>
                  <div className="lc-an-kpi-val">
                    <strong>{health.peakConcurrency > 0 ? `${fmt(health.peakConcurrency)}×` : '—'}</strong>
                    <span className={`lc-an-pill lc-an-pill-${health.fleetTone}`}>{t(`analysis.health.tone.${health.fleetTone}`)}</span>
                  </div>
                  <span className="lc-analysis-detail">
                    {t('analysis.health.fleetMeta', {
                      branches: fmt(delegation?.branchCount ?? 0),
                      repeat: health.avgRepeat === null ? '—' : fmtShare(health.avgRepeat, 1),
                    })}
                  </span>
                </button>

                <button type="button" className="lc-card lc-an-kpi" onClick={() => { setSubView('drift') }}>
                  <span className="lc-an-kpi-label">{t('analysis.health.drift')}</span>
                  <div className="lc-an-kpi-val">
                    <strong>{health.planAlignment === null ? '—' : fmtShare(health.planAlignment, 1)}</strong>
                    <span className={`lc-an-pill lc-an-pill-${health.driftTone}`}>{t(`analysis.health.tone.${health.driftTone}`)}</span>
                  </div>
                  <span className="lc-analysis-detail">
                    {t('analysis.health.driftMeta', { cycles: fmt(taskFlow?.reworkCycles ?? 0) })}
                  </span>
                </button>
              </div>
            )}

            {(subView === 'overview' || subView === 'semantics') && semantics !== undefined && (
              <AnalysisSemanticsCard
                semantics={semantics}
                cot={cot}
                t={t}
                selectedInteraction={selectedInteraction}
                onSelectInteraction={setSelectedInteraction}
                onPickStep={pickPulseStep}
                ai={ai}
              />
            )}

            {(subView === 'overview' || subView === 'loops') && (
              <AnalysisLoopsCard
                findings={loopFindings}
                severity={severity}
                onSeverityChange={setSeverity}
                selectedInteraction={selectedInteraction}
                onClearInteraction={clearInteraction}
                selectedKey={selectedFindingKey}
                onSelectKey={setSelectedFindingKey}
                onJumpEvidence={jumpEvidence}
                onAskFinding={askLoop}
                t={t}
              />
            )}

            {subView === 'overview' && (
              <div className="lc-an-preview-row">
                <section className="lc-card lc-analysis-card lc-an-preview-card">
                  <div className="lc-an-card-head">
                    <h2>{t('analysis.p3.title')}</h2>
                    <button type="button" className="lc-an-link-btn" onClick={() => { setSubView('fleet') }}>
                      {t('analysis.preview.openFleet')} →
                    </button>
                  </div>
                  <p className="lc-analysis-detail">
                    {fleet.loading ? t('analysis.loading') : t('analysis.preview.fleetSummary', {
                      branches: fmt(delegation?.branchCount ?? 0),
                      peak: fmt(delegation?.peakConcurrency ?? 0),
                      findings: fmt(delegation?.findingCount ?? 0),
                    })}
                  </p>
                </section>

                <section className="lc-card lc-analysis-card lc-an-preview-card">
                  <div className="lc-an-card-head">
                    <h2>{t('analysis.p4.title')}</h2>
                    <button type="button" className="lc-an-link-btn" onClick={() => { setSubView('drift') }}>
                      {t('analysis.preview.openDrift')} →
                    </button>
                  </div>
                  {previewStages.length > 0 && (
                    <div className="lc-an-stack-bar lc-an-stack-sm" aria-hidden="true">
                      {previewStages.map(s => (
                        <span key={s.phase} className="lc-an-stack-seg" style={{ width: `${Math.max(3, s.share * 100)}%`, background: s.color }} />
                      ))}
                    </div>
                  )}
                  <p className="lc-analysis-detail">
                    {t('analysis.preview.driftSummary', {
                      deviations: fmt(driftFindings.length),
                      cycles: fmt(taskFlow?.reworkCycles ?? 0),
                    })}
                  </p>
                </section>
              </div>
            )}

            {subView === 'fleet' && (
              fleet.loading ? (
                <section className="lc-card lc-analysis-card" role="status" aria-busy="true" aria-label={t('analysis.loading')}>
                  <SkeletonRows rows={4} />
                </section>
              ) : fleet.error ? (
                <section className="lc-card lc-analysis-card">
                  <div role="alert" className="lc-analysis-status">
                    <span>{t('analysis.loadFailed')}</span>
                    <button type="button" className="lc-analysis-action" onClick={fleet.retry}>{t('error.retry')}</button>
                  </div>
                </section>
              ) : delegation !== undefined && (
                <AnalysisFleetCard
                  data={delegation}
                  t={t}
                  onJumpStep={jumpSingleStep}
                  onOpenSession={onOpenSession}
                  onAskFinding={askFinding}
                />
              )
            )}

            {subView === 'drift' && taskFlow !== undefined && (
              <AnalysisDriftCard
                data={taskFlow}
                driftFindings={driftFindings}
                onJumpEvidence={jumpEvidence}
                onJumpStep={jumpSingleStep}
                onAskFinding={askLoop}
                t={t}
              />
            )}

            {subView === 'skills' && skills !== undefined && (
              <AnalysisSkillsPanel data={skills} t={t} onJumpStep={jumpSingleStep} />
            )}
          </div>
        )}
      </div>
    </section>
  )
}

export function makeAnalysisView(ctx: ClientCtx, kit: ViewKit, settings: ContextSettings): (props: SessionStandardProps) => ReactElement {
  const UpgradeGate = makeUpgradeGate(kit)
  const ErrorBoundary = makeErrorBoundary(kit.t)
  const { t } = kit
  const onJump = (): void => { if (!activateViewTab(t('tab.context'))) openContextSidebar(ctx) }
  const onOpenSession = (id: string): void => { openSessionVia(ctx, id) }

  function NativeAnalysisBody(props: SessionStandardProps): ReactElement | null {
    kit.useLocaleTick()
    const read = seatOf<NonNullable<SessionStandardProps['useProjection']>>(props.useProjection, noProjection)
    const marker = read('contextTimeline', selectAnalysisGate)
    const dock = useAgentDockController(ctx, {
      mode: 'fallback',
      slotName: ANALYSIS_AGENT_CHAT_SLOT,
      host: { SessionProvider: props.SessionProvider, renderSlot: props.renderSlot },
    })
    const sessionId = props.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') return null
    const gate = unsupportedOf(marker)
    if (gate !== null) return <UpgradeGate sessionId={sessionId} {...gate} />
    if (marker === undefined && read !== noProjection) return <LoadingLane />
    const catalog = asRecord(sessionsFaceOf(ctx)?.list?.getSnapshot())
    const row = agentRowOf(asRecord(catalog?.byId)?.[sessionId])
    const title = row?.displayTitle ?? row?.title
    const quoteCurrent = (): void => {
      const labels = briefLabelsOf(t)
      const briefTarget: AgentBriefTarget = { kind: 'session', sessionId, title, source: 'dsh' }
      const toolsEnabled = settings.agentTools() === 'on'
      const prompt = formatAgentBrief(briefTarget, { toolsEnabled, labels })
      const promptWithTools = toolsEnabled ? undefined : formatAgentBrief(briefTarget, { toolsEnabled: true, labels })
      void dock.openWithBrief({
        prompt,
        ...(promptWithTools === undefined ? {} : { promptWithTools }),
        quoteSummary: quoteSummaryOf(briefTarget, labels),
        sourceSessionId: sessionId,
      })
    }
    const body = (
      <AnalysisView sessionId={sessionId} t={t} onJump={onJump} onOpenSession={onOpenSession}
        agent={{ ctx, settings, title, source: 'dsh', preferSidebar: true }} />
    )
    return (
      <AgentDockContext.Provider value={dock}>
        <div className={
          'lc-insight-shell lc-an-dock-shell'
          + (dock.canDock && dock.open ? ' lc-insight-shell-dock' : '')
        }>
          <div className="lc-insight-main">{body}</div>
          <AgentDockPanel dock={dock} ctx={ctx} settings={settings} t={t}
            defaultTarget={{ sourceSessionId: sessionId }} onQuoteCurrent={quoteCurrent} />
        </div>
      </AgentDockContext.Provider>
    )
  }

  return function NativeAnalysisView(props: SessionStandardProps): ReactElement {
    return <ErrorBoundary key={props.sessionId}><NativeAnalysisBody key={seatKeyOf(props)} {...props} /></ErrorBoundary>
  }
}
