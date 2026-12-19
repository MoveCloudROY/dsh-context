import { createElement as h, type ComponentType, type ReactElement, type ReactNode } from 'react'
import { asRecord } from '../../shared/decode'
import type { ClientCtx } from '../dshFaces'
import { seatKeyOf, seatOf } from '../seats'

export const INSIGHT_AGENT_CHAT_SLOT = 'dsh-context.insight.agent'
export const ANALYSIS_AGENT_CHAT_SLOT = 'dsh-context.analysis.agent'

export type WorkspaceSelectedCallback = (workspaceId: string, adopt: (sessionId: string) => void) => Promise<void>

export interface EmbeddedAgentHostProps {
  SessionProvider?: ComponentType<{ session: unknown; children?: ReactNode }>
  renderSlot?: (name: string, ownerProps?: Record<string, unknown>) => ReactNode
}

type SelectorHook = <T>(selector: (value: unknown) => T) => T | undefined
type FactorySlotRenderer = (
  name: string,
  input: Record<string, unknown>,
  options?: { slots?: Record<string, unknown> },
) => ReactElement | null

const NO_HOOK: SelectorHook = () => undefined

function selectSessionPhaseKey(value: unknown): string {
  const session = asRecord(value)
  const blank = session?.blank === true ? '1' : '0'
  const awaiting = session?.awaitingFirstTurn === true ? '1' : '0'
  const running = session?.running === true ? '1' : '0'
  const attempted = session?.promptAttempted === true ? '1' : '0'
  const openState = typeof session?.openState === 'string' ? session.openState : ''
  return `${blank}${awaiting}${running}${attempted}:${openState}`
}

function selectHasActiveTargets(value: unknown): boolean {
  const activeTargets = asRecord(value)?.activeTargets as { size?: unknown } | undefined
  return typeof activeTargets?.size === 'number' && activeTargets.size > 0
}

export function canEmbedAgentChat(ctx: ClientCtx, host: EmbeddedAgentHostProps): boolean {
  if (typeof host.SessionProvider !== 'function' || typeof host.renderSlot !== 'function') return false
  try {
    return typeof asRecord(ctx.get('sessions'))?.retain === 'function'
  } catch {
    return false
  }
}

export function FixedChatConversationView(props: Record<string, unknown>): ReactElement | null {
  const renderSlot = props.renderSlot as ((name: string, owner?: Record<string, unknown>) => ReactElement | null) | undefined
  return typeof renderSlot === 'function' ? renderSlot('conversation.session', { view: 'chat' }) : null
}

function EmbeddedAgentConversationBody(props: Record<string, unknown>): ReactElement | null {
  const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
  const readSession = seatOf<SelectorHook>(props.useSession, NO_HOOK)
  const readConversation = seatOf<SelectorHook>(props.useConversation, NO_HOOK)
  const readSessions = seatOf<SelectorHook>(props.useSessions, NO_HOOK)
  const sessionKey = readSession(selectSessionPhaseKey) ?? '0000:'
  const hasActiveTargets = readConversation(selectHasActiveTargets) === true
  const summaryBlank = readSessions((state) => {
    const byId = asRecord(asRecord(state)?.byId)
    return asRecord(byId?.[sessionId])?.blank === true
  }) === true
  const renderFactorySlot = props.renderFactorySlot as FactorySlotRenderer | undefined
  if (typeof renderFactorySlot !== 'function') return null

  const blank = sessionKey[0] === '1'
  const awaiting = sessionKey[1] === '1'
  const running = sessionKey[2] === '1'
  const promptAttempted = sessionKey[3] === '1'
  const openState = sessionKey.slice(5)
  const active = hasActiveTargets || (!blank && !awaiting) || running
  const shellPhase = active ? 'active' : promptAttempted ? 'engaging' : 'blank'
  const settling = shellPhase === 'blank' && openState === 'loading' && !summaryBlank
  const hero = shellPhase === 'blank' && (openState === 'open' || summaryBlank)
  const phase = settling ? 'settling' : hero ? 'hero' : 'active'
  const onWorkspaceSelected = typeof props.onWorkspaceSelected === 'function'
    ? props.onWorkspaceSelected as WorkspaceSelectedCallback
    : undefined

  return renderFactorySlot(
    'conversation.content',
    { variant: 'embedded', phase, hero, ...(onWorkspaceSelected === undefined ? {} : { onWorkspaceSelected }) },
    { slots: { views: FixedChatConversationView } },
  )
}

export function EmbeddedAgentConversationSlot(props: { sessionId?: string } & Record<string, unknown>): ReactElement {
  return h(EmbeddedAgentConversationBody, { key: seatKeyOf(props), ...props })
}
