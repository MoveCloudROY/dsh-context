import { useRef, type ReactElement } from 'react'
import { ANALYSIS_PARTS } from '../../shared/analysis'
import type { Translate } from '../i18n'
import { asRecord, seatKeyOf, seatOf, unsupportedOf, type ClientCtx, type SessionStandardProps } from '../services'
import { activateViewTab, openContextSidebar, requestContextFocus } from '../viewFocus'
import type { ViewKit } from '../viewkit'
import { analysisCards } from './analysisCards'
import { makeErrorBoundary } from './errorBoundary'
import { LoadingLane } from './skeleton'
import { makeUpgradeGate } from './upgradeGate'
import { useConversationSurface } from './useConversationSurface'

interface AnalysisViewProps {
  sessionId: string
  t: Translate
  onJump: () => void
}

const noProjection = (): undefined => undefined

function selectAnalysisGate(value: unknown): unknown {
  const timeline = asRecord(value)
  return timeline === null ? undefined : timeline.unsupported ?? null
}

export function AnalysisView({ sessionId, t, onJump }: AnalysisViewProps): ReactElement {
  const ref = useRef<HTMLElement>(null)
  useConversationSurface(ref)
  const jump = (seq: number): void => {
    requestContextFocus(sessionId, seq, 'step', { overview: false })
    onJump()
  }
  return <section className="lc-root lc-analysis" ref={ref} aria-label={t('tab.analysis')}>
    <div className="lc-analysis-grid">
      {ANALYSIS_PARTS.map((part) => {
        const Card = analysisCards[part]
        return <Card key={part} sessionId={sessionId} t={t} jump={jump} />
      })}
    </div>
  </section>
}

export function makeAnalysisView(ctx: ClientCtx, kit: ViewKit): (props: SessionStandardProps) => ReactElement {
  const UpgradeGate = makeUpgradeGate(kit)
  const ErrorBoundary = makeErrorBoundary(kit.t)
  const { t } = kit
  const onJump = (): void => { if (!activateViewTab(t('tab.context'))) openContextSidebar(ctx) }

  function NativeAnalysisBody(props: SessionStandardProps): ReactElement | null {
    kit.useLocaleTick()
    const read = seatOf<NonNullable<SessionStandardProps['useProjection']>>(props.useProjection, noProjection)
    const marker = read('contextTimeline', selectAnalysisGate)
    const sessionId = props.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') return null
    const gate = unsupportedOf(marker)
    if (gate !== null) return <UpgradeGate sessionId={sessionId} {...gate} />
    if (marker === undefined && read !== noProjection) return <LoadingLane />
    return <AnalysisView sessionId={sessionId} t={t} onJump={onJump} />
  }

  return function NativeAnalysisView(props: SessionStandardProps): ReactElement {
    return <ErrorBoundary key={props.sessionId}><NativeAnalysisBody key={seatKeyOf(props)} {...props} /></ErrorBoundary>
  }
}
