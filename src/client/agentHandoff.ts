import { asPlainObject, asRecord, stringOf } from '../shared/decode'
import { isExternalSessionId } from '../shared/external'
import { openResourceVia, workspaceOf, type ClientCtx } from './dshFaces'
import { currentSessionOf } from './overviewModel'

export interface AgentHandoffRequest {
  prompt: string
  sourceSessionId?: string
  cwd?: string
  preferSidebar?: boolean
}

export type AgentHandoffResult =
  | { ok: true; sessionId: string; placement: 'sidebar' | 'main'; draftApplied: boolean }
  | { ok: true; placement: 'clipboard'; draftApplied: false }
  | { ok: false; reason: 'unavailable' | 'create-failed'; message?: string }

type WorkspaceTarget = { workspaceId?: string; cwd?: string }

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

function persistDraft(sessionId: string, prompt: string): boolean {
  try {
    const key = `dsh.conversation.${sessionId}`
    const storage = localStorage
    let stored: Record<string, unknown> | null = null
    try {
      stored = asPlainObject(JSON.parse(storage.getItem(key) ?? 'null'))
    } catch {}
    storage.setItem(key, JSON.stringify({ ...stored, draft: prompt, view: 'chat' }))
    return true
  } catch {
    return false
  }
}

function initializeBoundDraft(ctx: ClientCtx, sessionId: string, prompt: string): boolean {
  try {
    const input = asRecord(asRecord(ctx.get('conversation'))?.input)
    const initialize = input?.requestDraftInitialization
    if (typeof initialize !== 'function') return false
    const sessions = asRecord(ctx.get('sessions'))
    const getBinding = sessions?.binding
    const binding = typeof getBinding === 'function' ? asRecord(getBinding.call(sessions, sessionId)) : null
    return binding !== null && initialize.call(input, binding, { prompt, whenDraftExists: 'replace' }) === 'applied'
  } catch {
    return false
  }
}

export function seedSessionDraft(ctx: ClientCtx, sessionId: string, prompt: string): boolean {
  const persisted = persistDraft(sessionId, prompt)
  return initializeBoundDraft(ctx, sessionId, prompt) || persisted
}

function createSessionVia(ctx: ClientCtx): ((target: WorkspaceTarget) => unknown) | undefined {
  try {
    const sessions = asRecord(ctx.get('sessions'))
    const create = sessions?.create
    if (typeof create === 'function') return (create as (target: WorkspaceTarget) => unknown).bind(sessions)
  } catch {}
  return undefined
}

function openMainSession(ctx: ClientCtx, sessionId: string): boolean {
  try {
    const workspace = asRecord(ctx.get('uiWorkspace'))
    const open = workspace?.openSession
    if (typeof open === 'function') {
      open.call(workspace, sessionId)
      return true
    }
  } catch {}
  return false
}

async function copyDraft(prompt: string): Promise<AgentHandoffResult> {
  try {
    await navigator.clipboard.writeText(prompt)
    return { ok: true, placement: 'clipboard', draftApplied: false }
  } catch {
    return { ok: false, reason: 'unavailable' }
  }
}

export async function launchAgentDiagnosis(ctx: ClientCtx, request: AgentHandoffRequest): Promise<AgentHandoffResult> {
  const create = createSessionVia(ctx)
  if (create === undefined) return copyDraft(request.prompt)

  let sessionId: string | undefined
  try {
    sessionId = stringOf(await create(resolveTargetWorkspace(ctx, request.sourceSessionId, request.cwd)))
  } catch (error) {
    const message = stringOf(error instanceof Error ? error.message : error)
    return { ok: false, reason: 'create-failed', ...(message === undefined ? {} : { message }) }
  }
  if (sessionId === undefined) return { ok: false, reason: 'create-failed' }

  const draftApplied = seedSessionDraft(ctx, sessionId, request.prompt)
  let placement: 'sidebar' | 'main' = 'main'
  if (request.preferSidebar === true) {
    try {
      const openSidebar = openResourceVia(ctx)
      if (openSidebar?.(`dsh-resource://subagentchat/session/${encodeURIComponent(sessionId)}`, {
        kind: 'subagentchat', preferNewPane: true,
      })) placement = 'sidebar'
    } catch {}
  }
  if (placement === 'main' && !openMainSession(ctx, sessionId)) return copyDraft(request.prompt)
  return { ok: true, sessionId, placement, draftApplied: draftApplied || initializeBoundDraft(ctx, sessionId, request.prompt) }
}
