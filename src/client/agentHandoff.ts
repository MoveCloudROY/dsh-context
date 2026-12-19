import type { AgentQuoteSummary } from '../shared/agentBrief'
import { asPlainObject, asRecord, stringOf } from '../shared/decode'
import { isExternalSessionId } from '../shared/external'
import { openResourceVia, openSessionVia, workspaceOf, type ClientCtx, type SessionReferenceLike } from './dshFaces'
import { currentSessionOf } from './overviewModel'
import { registerRetentionCleanup, trimRetentionMap } from './retention'

export interface AgentHandoffRequest {
  prompt: string
  quoteSummary?: AgentQuoteSummary
  sourceSessionId?: string
  cwd?: string
  preferSidebar?: boolean
  allowMainFallback?: boolean
}

export type AgentHandoffResult =
  | { ok: true; sessionId: string; placement: 'sidebar' | 'main'; draftApplied: boolean; reused?: boolean }
  | { ok: true; placement: 'clipboard'; draftApplied: false }
  | { ok: false; reason: 'unavailable' | 'create-failed'; message?: string }
  | { ok: false; reason: 'sidebar-rejected'; sessionId: string; draftApplied: boolean }

export type SessionCreateResult =
  | { ok: true; sessionId: string }
  | { ok: false; reason: 'unavailable' | 'create-failed'; message?: string }

export type WorkspaceTarget = { workspaceId?: string; cwd?: string }

const sidebarSessions = new Map<string, string>()
let cleanupRegistered = false

function ensureCleanup(): void {
  if (cleanupRegistered) return
  cleanupRegistered = true
  registerRetentionCleanup(() => {
    cleanupRegistered = false
    sidebarSessions.clear()
  })
}

function rememberSidebarSession(sourceSessionId: string, diagnosticSessionId: string): void {
  ensureCleanup()
  sidebarSessions.delete(sourceSessionId)
  sidebarSessions.set(sourceSessionId, diagnosticSessionId)
  trimRetentionMap(sidebarSessions, 'sidebarAgentSessions')
}

export function resetAgentHandoff(): void {
  sidebarSessions.clear()
}

function sessionChatAddress(sessionId: string): string {
  return `dsh-resource://subagentchat/session/${encodeURIComponent(sessionId)}`
}

export function resolveTargetWorkspace(ctx: ClientCtx, sourceSessionId?: string, explicitCwd?: string): WorkspaceTarget {
  const requestedCwd = stringOf(explicitCwd)
  const sessionId = stringOf(sourceSessionId) ?? (requestedCwd === undefined ? currentSessionOf({})?.id : undefined)
  const nativeId = sessionId !== undefined && !isExternalSessionId(sessionId) ? sessionId : undefined
  const cwd = workspaceOf(ctx, nativeId) ?? requestedCwd
  if (nativeId === undefined && cwd === undefined) return {}

  let pathMatch: string | undefined
  try {
    const list = asRecord(asRecord(ctx.get('workspaces'))?.list)
    const getSnapshot = list?.getSnapshot
    const items = typeof getSnapshot === 'function' ? asRecord(getSnapshot.call(list))?.items : null
    if (Array.isArray(items)) {
      for (const item of items) {
        try {
          const workspace = asRecord(item)
          if (workspace === null) continue
          const workspaceId = stringOf(workspace.workspaceId)
          if (workspaceId === undefined) continue
          const sessionIds = nativeId === undefined ? null : workspace.sessionIds
          if (Array.isArray(sessionIds) && Array.prototype.includes.call(sessionIds, nativeId)) return { workspaceId }
          if (pathMatch === undefined && cwd !== undefined && workspace.path === cwd) pathMatch = workspaceId
        } catch {}
      }
    }
  } catch {}
  if (pathMatch !== undefined) return { workspaceId: pathMatch }
  return cwd === undefined ? {} : { cwd }
}

function readStoredConversation(sessionId: string): Record<string, unknown> | null {
  try {
    return asPlainObject(JSON.parse(localStorage.getItem(`dsh.conversation.${sessionId}`) ?? 'null'))
  } catch {
    return null
  }
}

function joinDraftText(existing: string, next: string): string {
  return existing.trim() === '' ? next : `${existing}\n\n${next}`
}

function persistDraft(sessionId: string, prompt: string, mode: 'replace' | 'append' = 'replace'): boolean {
  try {
    const key = `dsh.conversation.${sessionId}`
    const stored = readStoredConversation(sessionId)
    let draft: unknown = prompt
    if (mode === 'append' && stored !== null) {
      if (typeof stored.draft === 'string') {
        draft = joinDraftText(stored.draft, prompt)
      } else {
        const draftObj = asPlainObject(stored.draft)
        if (draftObj !== null && typeof draftObj.text === 'string') {
          draft = { ...draftObj, text: joinDraftText(draftObj.text, prompt) }
        }
      }
    }
    localStorage.setItem(key, JSON.stringify({ ...stored, draft, view: 'chat' }))
    return true
  } catch {
    return false
  }
}

function inputFacadeOf(ctx: ClientCtx, sessionId: string): Record<string, unknown> | null {
  try {
    const input = asRecord(asRecord(ctx.get('conversation'))?.input)
    const resolveFor = input?.for
    if (typeof resolveFor !== 'function') return null
    const sessions = asRecord(ctx.get('sessions'))
    const scopeFn = sessions?.scope
    if (typeof scopeFn !== 'function') return null
    const scope: unknown = (scopeFn as (id: string) => unknown).call(sessions, sessionId)
    if (scope === undefined || scope === null) return null
    return asRecord((resolveFor as (target: unknown) => unknown).call(input, scope))
  } catch {
    return null
  }
}

export function readSessionDraftText(ctx: ClientCtx, sessionId: string): string | null {
  const facade = inputFacadeOf(ctx, sessionId)
  if (facade !== null) {
    try {
      const stateStore = asRecord(facade.state)
      const getSnapshot = stateStore?.getSnapshot
      const snap = typeof getSnapshot === 'function'
        ? asRecord((getSnapshot as () => unknown).call(stateStore))
        : null
      if (typeof snap?.draft === 'string') return snap.draft
    } catch {}
  }
  const stored = readStoredConversation(sessionId)
  if (typeof stored?.draft === 'string') return stored.draft
  const draftObj = asPlainObject(stored?.draft)
  return typeof draftObj?.text === 'string' ? draftObj.text : null
}

export function focusSessionInput(ctx: ClientCtx, sessionId: string): boolean {
  try {
    const facade = inputFacadeOf(ctx, sessionId)
    const focus = facade?.focus
    if (typeof focus === 'function') {
      focus.call(facade)
      return true
    }
  } catch {}
  return false
}

function initializeBoundDraft(
  ctx: ClientCtx,
  sessionId: string,
  prompt: string,
  whenDraftExists: 'replace' | 'append',
): boolean {
  try {
    const input = asRecord(asRecord(ctx.get('conversation'))?.input)
    const initialize = input?.requestDraftInitialization
    if (typeof initialize !== 'function') return false
    const sessions = asRecord(ctx.get('sessions'))
    const getBinding = sessions?.binding
    const binding = typeof getBinding === 'function' ? asRecord(getBinding.call(sessions, sessionId)) : null
    return binding !== null && initialize.call(input, binding, { prompt, whenDraftExists }) === 'applied'
  } catch {
    return false
  }
}

export function seedSessionDraft(ctx: ClientCtx, sessionId: string, prompt: string): boolean {
  const persisted = persistDraft(sessionId, prompt, 'replace')
  const applied = initializeBoundDraft(ctx, sessionId, prompt, 'replace')
  if (applied) focusSessionInput(ctx, sessionId)
  return applied || persisted
}

export function appendLiveDraft(
  ctx: ClientCtx,
  sessionId: string,
  prompt: string,
  quoteSummary?: AgentQuoteSummary,
): boolean {
  const facade = inputFacadeOf(ctx, sessionId)
  if (facade !== null && typeof facade.insertQuote === 'function') {
    try {
      const insertQuote = facade.insertQuote as (text: string, summary?: AgentQuoteSummary) => unknown
      const inserted = quoteSummary === undefined
        ? insertQuote.call(facade, prompt)
        : insertQuote.call(facade, prompt, quoteSummary)
      if (inserted === true) return true
    } catch {}
  }
  if (initializeBoundDraft(ctx, sessionId, prompt, 'append')) {
    focusSessionInput(ctx, sessionId)
    return true
  }
  if (facade !== null && typeof facade.setDraft === 'function') {
    try {
      const stateStore = asRecord(facade.state)
      const getSnapshot = stateStore?.getSnapshot
      const snap = typeof getSnapshot === 'function'
        ? asRecord((getSnapshot as () => unknown).call(stateStore))
        : null
      const phase = snap?.phase
      if (phase === undefined || phase === 'plain') {
        const existing = typeof snap?.draft === 'string' ? snap.draft : ''
        ;(facade.setDraft as (text: string) => void).call(facade, joinDraftText(existing, prompt))
        if (typeof facade.focus === 'function') (facade.focus as () => void).call(facade)
        return true
      }
    } catch {}
  }
  return false
}

export function appendSessionDraft(
  ctx: ClientCtx,
  sessionId: string,
  prompt: string,
  quoteSummary?: AgentQuoteSummary,
): boolean {
  if (appendLiveDraft(ctx, sessionId, prompt, quoteSummary)) return true
  return persistDraft(sessionId, prompt, 'append')
}

export function sessionExists(ctx: ClientCtx, sessionId: string): boolean {
  try {
    const list = asRecord(asRecord(ctx.get('sessions'))?.list)
    const getSnapshot = list?.getSnapshot
    const snap = typeof getSnapshot === 'function' ? asRecord(getSnapshot.call(list)) : null
    const byId = asRecord(snap?.byId)
    if (byId === null) return true
    if (byId[sessionId] !== undefined) return true
    return snap?.phase !== 'ready'
  } catch {
    return true
  }
}

export function retainAgentSession(ctx: ClientCtx, sessionId: string): SessionReferenceLike | null {
  try {
    const sessions = asRecord(ctx.get('sessions'))
    const retain = sessions?.retain
    if (typeof retain !== 'function') return null
    const ref = asRecord(retain.call(sessions, sessionId, { source: 'dsh-context', facets: { conversation: true } }))
    if (ref !== null && typeof ref.release === 'function') {
      return ref as unknown as SessionReferenceLike
    }
  } catch {}
  return null
}

function createSessionVia(ctx: ClientCtx): ((target: WorkspaceTarget) => unknown) | undefined {
  try {
    const sessions = asRecord(ctx.get('sessions'))
    const create = sessions?.create
    if (typeof create === 'function') return (create as (target: WorkspaceTarget) => unknown).bind(sessions)
  } catch {}
  return undefined
}

export async function createAgentSession(ctx: ClientCtx, target: WorkspaceTarget = {}): Promise<SessionCreateResult> {
  const create = createSessionVia(ctx)
  if (create === undefined) return { ok: false, reason: 'unavailable' }
  let sessionId: string | undefined
  try {
    sessionId = stringOf(await create(target))
  } catch (error) {
    const message = stringOf(error instanceof Error ? error.message : error)
    return { ok: false, reason: 'create-failed', ...(message === undefined ? {} : { message }) }
  }
  if (sessionId === undefined) return { ok: false, reason: 'create-failed' }
  return { ok: true, sessionId }
}

export async function copyAgentBrief(prompt: string): Promise<AgentHandoffResult> {
  try {
    await navigator.clipboard.writeText(prompt)
    return { ok: true, placement: 'clipboard', draftApplied: false }
  } catch {
    return { ok: false, reason: 'unavailable' }
  }
}

export async function launchAgentDiagnosis(ctx: ClientCtx, request: AgentHandoffRequest): Promise<AgentHandoffResult> {
  if (request.preferSidebar === true && request.sourceSessionId !== undefined) {
    const existingId = sidebarSessions.get(request.sourceSessionId)
    if (existingId !== undefined) {
      const openSidebar = sessionExists(ctx, existingId) ? openResourceVia(ctx) : undefined
      if (openSidebar?.(sessionChatAddress(existingId), { kind: 'subagentchat', preferNewPane: true }) === true) {
        rememberSidebarSession(request.sourceSessionId, existingId)
        const draftApplied = appendSessionDraft(ctx, existingId, request.prompt, request.quoteSummary)
        focusSessionInput(ctx, existingId)
        return { ok: true, sessionId: existingId, placement: 'sidebar', draftApplied, reused: true }
      }
      sidebarSessions.delete(request.sourceSessionId)
    }
  }

  const created = await createAgentSession(ctx, resolveTargetWorkspace(ctx, request.sourceSessionId, request.cwd))
  if (!created.ok) {
    if (created.reason === 'unavailable') return copyAgentBrief(request.prompt)
    return created
  }
  const { sessionId } = created

  const draftApplied = seedSessionDraft(ctx, sessionId, request.prompt)
  let placement: 'sidebar' | 'main' = 'main'
  if (request.preferSidebar === true) {
    try {
      const openSidebar = openResourceVia(ctx)
      if (openSidebar?.(sessionChatAddress(sessionId), {
        kind: 'subagentchat', preferNewPane: true,
      })) placement = 'sidebar'
    } catch {}
    if (placement === 'sidebar' && request.sourceSessionId !== undefined) {
      rememberSidebarSession(request.sourceSessionId, sessionId)
    } else if (placement === 'main' && request.allowMainFallback === false) {
      return { ok: false, reason: 'sidebar-rejected', sessionId, draftApplied }
    }
  }
  if (placement === 'main' && !openSessionVia(ctx, sessionId)) return copyAgentBrief(request.prompt)
  const finalDraft = draftApplied || initializeBoundDraft(ctx, sessionId, request.prompt, 'replace')
  focusSessionInput(ctx, sessionId)
  return { ok: true, sessionId, placement, draftApplied: finalDraft }
}
