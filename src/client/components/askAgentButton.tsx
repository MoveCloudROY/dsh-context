import { useEffect, useId, useRef, useState, type ReactElement } from 'react'
import { formatAgentBrief, quoteSummaryOf, type AgentBriefLabels, type AgentBriefTarget } from '../../shared/agentBrief'
import { useAgentDock, useAgentToolsState } from '../agentDock'
import { copyAgentBrief, launchAgentDiagnosis } from '../agentHandoff'
import { openPluginSettings, openSessionVia, type ClientCtx } from '../dshFaces'
import type { Translate } from '../i18n'
import type { ContextSettings } from '../settings'
import { useEscapeClose } from './escapeClose'

export type AgentFindingBrief = Omit<Extract<AgentBriefTarget, { kind: 'finding' }>, 'kind' | 'sessionId' | 'title' | 'source'>

export function briefLabelsOf(t: Translate): AgentBriefLabels {
  return {
    session: t('agent.brief.session'),
    finding: t('agent.brief.finding'),
    step: t('agent.brief.step'),
    overview: t('agent.brief.overview'),
    quoteSession: t('agent.brief.quoteSession'),
    quoteOverview: t('agent.brief.quoteOverview'),
    title: t('agent.brief.title'),
    source: t('agent.brief.source'),
    steps: t('agent.brief.steps'),
    tokens: t('agent.brief.tokens'),
    cost: t('agent.brief.cost'),
    health: t('agent.brief.health'),
    findingLabel: t('agent.brief.findingLabel'),
    findingKind: t('agent.brief.findingKind'),
    severity: t('agent.brief.severity'),
    stepNumber: t('agent.brief.stepNumber'),
    interactionIndex: t('agent.brief.interactionIndex'),
    detail: t('agent.brief.detail'),
    deltaTokens: t('agent.brief.deltaTokens'),
    cacheHit: t('agent.brief.cacheHit'),
    summary: t('agent.brief.summary'),
    range: t('agent.brief.range'),
    query: t('agent.brief.query'),
    group: t('agent.brief.group'),
    totalSessions: t('agent.brief.totalSessions'),
    topSessions: t('agent.brief.topSessions'),
    loadSkill: t('agent.brief.loadSkill'),
    compareSessions: t('agent.brief.compareSessions'),
    snapshotOnly: t('agent.brief.snapshotOnly'),
    recommendations: t('agent.brief.recommendations'),
  }
}

interface AskAgentButtonProps {
  ctx: ClientCtx
  settings: ContextSettings
  t: Translate
  target: () => AgentBriefTarget
  sourceSessionId?: string
  cwd?: string
  preferSidebar?: boolean
  label: string
  title?: string
  compact?: boolean
  className?: string
}

export function AskAgentButton({
  ctx, settings, t, target, sourceSessionId, cwd, preferSidebar, label, title, compact, className,
}: AskAgentButtonProps): ReactElement {
  const dock = useAgentDock()
  const { toolsEnabled, writable } = useAgentToolsState(settings)
  const activeDock = dock !== null && dock.canDock && (dock.mode === 'primary' || dock.open || dock.activeSessionId !== null)
    ? dock
    : null
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<'agent.copied' | 'agent.addedToChat' | 'agent.failed' | null>(null)
  const container = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const primary = useRef<HTMLButtonElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>()
  const dialogId = useId()

  const close = (): void => {
    setOpen(false)
    trigger.current?.focus()
  }
  useEscapeClose(open, close, false)

  useEffect(() => {
    if (!open) return
    primary.current?.focus()
    const outside = (event: PointerEvent): void => {
      if (!container.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', outside)
    return () => { document.removeEventListener('pointerdown', outside) }
  }, [open])

  useEffect(() => () => { clearTimeout(timer.current) }, [])

  const launch = async (enable: boolean, withTools: boolean): Promise<void> => {
    if (open) close()
    setBusy(true)
    clearTimeout(timer.current)
    setFeedback(null)
    let outcome: typeof feedback = 'agent.failed'
    try {
      const labels = briefLabelsOf(t)
      const briefTarget = target()
      const prompt = formatAgentBrief(briefTarget, { toolsEnabled: withTools, labels })
      const quoteSummary = quoteSummaryOf(briefTarget, labels)
      if (!enable || (await settings.set('agentTools', 'on') && settings.agentTools() === 'on')) {
        if (container.current === null) return
        if (activeDock !== null) {
          const promptWithTools = withTools ? undefined : formatAgentBrief(briefTarget, { toolsEnabled: true, labels })
          const result = await activeDock.openWithBrief({
            prompt,
            ...(promptWithTools === undefined ? {} : { promptWithTools }),
            quoteSummary,
            sourceSessionId,
            cwd,
          })
          if (result.copied === true) outcome = 'agent.copied'
          else if (result.ok) outcome = result.appended ? 'agent.addedToChat' : null
        } else {
          const allowMainFallback = !(dock !== null && dock.canDock && dock.mode === 'fallback' && preferSidebar === true)
          const result = await launchAgentDiagnosis(ctx, {
            prompt, quoteSummary, sourceSessionId, cwd, preferSidebar, allowMainFallback,
          })
          if (result.ok) {
            outcome = result.placement === 'clipboard'
              ? 'agent.copied'
              : result.draftApplied
                ? (result.reused === true ? 'agent.addedToChat' : null)
                : 'agent.failed'
          } else if (result.reason === 'sidebar-rejected' && dock !== null && dock.canDock) {
            const adopted = dock.adoptSession(result.sessionId, {
              ...(result.draftApplied ? {} : { fallbackPrompt: prompt }),
              dismissBanner: !withTools,
            })
            if (adopted) outcome = null
            else if (openSessionVia(ctx, result.sessionId)) outcome = result.draftApplied ? null : 'agent.failed'
            else {
              const copied = await copyAgentBrief(prompt)
              outcome = copied.ok ? 'agent.copied' : 'agent.failed'
            }
          }
        }
      }
    } catch {}
    if (container.current === null) return
    setBusy(false)
    if (outcome === null) return
    setFeedback(outcome)
    timer.current = setTimeout(() => { setFeedback(null) }, 3_000)
  }

  return (
    <div ref={container} className={`lc-agent${compact ? ' lc-agent-compact' : ''}${className ? ` ${className}` : ''}`}>
      <button type="button" ref={trigger} className="lc-agent-button lc-agent-trigger" title={title}
        aria-haspopup={toolsEnabled || activeDock !== null ? undefined : 'dialog'}
        aria-expanded={toolsEnabled || activeDock !== null ? undefined : open}
        aria-controls={open ? dialogId : undefined} aria-disabled={busy || undefined} onClick={() => {
          if (busy) return
          if (activeDock !== null) void launch(false, toolsEnabled)
          else if (toolsEnabled) void launch(false, true)
          else setOpen(!open)
        }}>{label}</button>
      {open && (
        <div id={dialogId} className="lc-agent-dialog" role="dialog" aria-labelledby={`${dialogId}-title`} aria-describedby={`${dialogId}-body`}>
          <strong id={`${dialogId}-title`}>{t('agent.offTitle')}</strong>
          <p id={`${dialogId}-body`}>{t('agent.offBody')}</p>
          <div className="lc-agent-actions">
            <button type="button" ref={primary} className="lc-agent-button lc-agent-primary" onClick={() => {
              if (writable) void launch(true, true)
              else {
                close()
                openPluginSettings(ctx)
              }
            }}>{t(writable ? 'agent.enableAndDraft' : 'agent.openSettings')}</button>
            <button type="button" className="lc-agent-button" onClick={() => { void launch(false, false) }}>{t('agent.draftWithoutTools')}</button>
            <button type="button" className="lc-agent-button" onClick={close}>{t('agent.cancel')}</button>
          </div>
        </div>
      )}
      {feedback !== null && <span className="lc-agent-feedback" role="status">{t(feedback)}</span>}
    </div>
  )
}
