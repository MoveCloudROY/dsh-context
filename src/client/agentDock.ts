import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore,
} from 'react'
import type { AgentQuoteSummary } from '../shared/agentBrief'
import { asRecord, stringOf } from '../shared/decode'
import {
  appendLiveDraft, appendSessionDraft, copyAgentBrief, createAgentSession, focusSessionInput,
  readSessionDraftText, resolveTargetWorkspace, retainAgentSession, seedSessionDraft, sessionExists,
} from './agentHandoff'
import type { EmbeddedAgentHostProps } from './components/embeddedAgentChat'
import { canEmbedAgentChat } from './components/embeddedAgentChat'
import { openSessionVia, type ClientCtx, type SessionReferenceLike } from './dshFaces'
import { registerRetentionCleanup } from './retention'
import type { ContextSettings } from './settings'

export const DOCK_WIDTH_KEY = 'dsh-context.agentDockWidth'
export const DEFAULT_DOCK_WIDTH = 420
export const MIN_DOCK_WIDTH = 320
export const MAX_DOCK_WIDTH = 640
export const MAX_DOCK_SESSIONS = 12
export const IDLE_RELEASE_MS = 20_000

export function useAgentToolsState(settings: ContextSettings): { toolsEnabled: boolean; writable: boolean } {
  const toolsEnabled = useSyncExternalStore(settings.store.subscribe, settings.agentTools) === 'on'
  const writable = useSyncExternalStore(settings.store.subscribe, () => {
    const state = settings.store.getSnapshot()
    return state.status === 'ready' && state.writable
  })
  return { toolsEnabled, writable }
}

export interface DockBriefRequest {
  prompt: string
  promptWithTools?: string
  quoteSummary?: AgentQuoteSummary
  sourceSessionId?: string
  cwd?: string
}

export interface DockTargetHint {
  sourceSessionId?: string
  cwd?: string
}

export interface AdoptSessionOptions {
  fallbackPrompt?: string
  dismissBanner?: boolean
}

export interface DockSessionItem {
  readonly id: string
  readonly label: string
  readonly running: boolean
}

export interface DockBriefOutcome {
  readonly ok: boolean
  readonly appended: boolean
  readonly copied?: boolean
}

export interface AgentDockHandle {
  readonly mode: 'primary' | 'fallback'
  readonly canDock: boolean
  readonly open: boolean
  readonly busy: boolean
  readonly activeSessionId: string | null
  readonly reference: SessionReferenceLike | null
  readonly sessions: readonly DockSessionItem[]
  readonly anyRunning: boolean
  readonly width: number
  readonly toolsBannerDismissed: boolean
  readonly slotName: string
  readonly host: EmbeddedAgentHostProps
  readonly failed: boolean
  toggleDock(this: void, hint?: DockTargetHint): void
  openWithBrief(this: void, request: DockBriefRequest): Promise<DockBriefOutcome>
  adoptSession(this: void, sessionId: string, options?: AdoptSessionOptions): boolean
  openNewSession(this: void, hint?: DockTargetHint): Promise<boolean>
  selectSession(this: void, sessionId: string): void
  closeDock(this: void): void
  popOutToMain(this: void): void
  setWidth(this: void, width: number): void
  dismissToolsBanner(this: void): void
  clearError(this: void): void
  upgradeDraftForTools(this: void): void
  handleWorkspaceSelected(this: void, workspaceId: string, adopt: (sessionId: string) => void): Promise<void>
}

export const AgentDockContext = createContext<AgentDockHandle | null>(null)

export function useAgentDock(): AgentDockHandle | null {
  return useContext(AgentDockContext)
}

export function clampDockWidth(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_DOCK_WIDTH
  return Math.min(MAX_DOCK_WIDTH, Math.max(MIN_DOCK_WIDTH, Math.round(value)))
}

function readStoredWidth(): number {
  try {
    const raw = localStorage.getItem(DOCK_WIDTH_KEY)
    if (raw === null) return DEFAULT_DOCK_WIDTH
    const parsed = Number(raw)
    return Number.isFinite(parsed) && parsed > 0 ? clampDockWidth(parsed) : DEFAULT_DOCK_WIDTH
  } catch {
    return DEFAULT_DOCK_WIDTH
  }
}

function writeStoredWidth(width: number): void {
  try {
    localStorage.setItem(DOCK_WIDTH_KEY, String(width))
  } catch {}
}

function safeRelease(ref: SessionReferenceLike | null): void {
  if (ref === null) return
  try { ref.release() } catch {}
}

function prependBounded(ids: readonly string[], id: string): string[] {
  return [id, ...ids.filter(existing => existing !== id)].slice(0, MAX_DOCK_SESSIONS)
}

function subscribeSessionsList(ctx: ClientCtx, listener: () => void): () => void {
  try {
    const list = asRecord(asRecord(ctx.get('sessions'))?.list)
    const subscribe = list?.subscribe
    if (typeof subscribe === 'function') {
      const dispose: unknown = (subscribe as (fn: () => void) => unknown).call(list, listener)
      if (typeof dispose === 'function') return dispose as () => void
    }
  } catch {}
  return () => {}
}

function serializeSessionsMeta(ctx: ClientCtx, ids: readonly string[]): string {
  if (ids.length === 0) return ''
  let byId: Record<string, unknown> | null = null
  try {
    const list = asRecord(asRecord(ctx.get('sessions'))?.list)
    const getSnapshot = list?.getSnapshot
    byId = typeof getSnapshot === 'function' ? asRecord(asRecord(getSnapshot.call(list))?.byId) : null
  } catch {}
  return ids.map((id) => {
    const row = asRecord(byId?.[id])
    const label = stringOf(row?.title) ?? stringOf(row?.displayTitle) ?? ''
    const running = row?.running === true ? '1' : '0'
    return `${id}\u0000${label}\u0000${running}`
  }).join('\u0001')
}

function parseSessionsMeta(raw: string): DockSessionItem[] {
  if (raw === '') return []
  return raw.split('\u0001').map((entry) => {
    const [id, label, running] = entry.split('\u0000')
    return {
      id,
      label,
      running: running === '1',
    }
  })
}

export interface AgentDockOptions {
  mode: 'primary' | 'fallback'
  slotName: string
  host: EmbeddedAgentHostProps
}

interface PendingPostMount {
  readonly sessionId: string
  readonly prompt?: string
  readonly quoteSummary?: AgentQuoteSummary
  readonly append?: boolean
}

interface InitialSnapshotSeed {
  readonly sessionId: string
  readonly snapshotPrompt: string
  readonly toolsPrompt: string
}

export function useAgentDockController(ctx: ClientCtx, options: AgentDockOptions): AgentDockHandle {
  const canDock = canEmbedAgentChat(ctx, options.host)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [sessionIds, setSessionIds] = useState<string[]>([])
  const [reference, setReference] = useState<SessionReferenceLike | null>(null)
  const [width, setWidthState] = useState<number>(readStoredWidth)
  const [toolsBannerDismissed, setToolsBannerDismissed] = useState(false)

  const mountedRef = useRef(true)
  const opSeqRef = useRef(0)
  const openRef = useRef(false)
  const activeIdRef = useRef<string | null>(null)
  const refRef = useRef<SessionReferenceLike | null>(null)
  const pendingRef = useRef<PendingPostMount | null>(null)
  const initialSeedRef = useRef<InitialSnapshotSeed | null>(null)

  const hasSessions = sessionIds.length > 0
  const metaRaw = useSyncExternalStore(
    useCallback((listener: () => void) => (hasSessions ? subscribeSessionsList(ctx, listener) : () => {}), [ctx, hasSessions]),
    () => serializeSessionsMeta(ctx, sessionIds),
  )
  const sessions = useMemo(() => parseSessionsMeta(metaRaw), [metaRaw])
  const anyRunning = sessions.some(item => item.running)
  const activeRunning = activeSessionId !== null && sessions.some(item => item.id === activeSessionId && item.running)

  const setOpenState = useCallback((next: boolean): void => {
    openRef.current = next
    setOpen(next)
  }, [])

  const invalidatePendingOp = useCallback((): void => {
    opSeqRef.current += 1
    pendingRef.current = null
    setBusy(false)
  }, [])

  const isCurrentOp = useCallback((seq: number): boolean => mountedRef.current && opSeqRef.current === seq, [])

  const releaseCurrent = useCallback((): void => {
    const current = refRef.current
    if (current === null) return
    refRef.current = null
    safeRelease(current)
    setReference(null)
  }, [])

  const retainFor = useCallback((sessionId: string): boolean => {
    const existing = refRef.current
    if (existing !== null && activeIdRef.current === sessionId) return true
    const next = retainAgentSession(ctx, sessionId)
    if (next === null) return false
    refRef.current = next
    safeRelease(existing)
    setReference(next)
    return true
  }, [ctx])

  useEffect(() => {
    mountedRef.current = true
    const dispose = registerRetentionCleanup(() => {
      invalidatePendingOp()
      initialSeedRef.current = null
      releaseCurrent()
    })
    return () => {
      mountedRef.current = false
      opSeqRef.current += 1
      pendingRef.current = null
      initialSeedRef.current = null
      dispose()
      const current = refRef.current
      refRef.current = null
      safeRelease(current)
    }
  }, [invalidatePendingOp, releaseCurrent])

  useEffect(() => {
    if (open || reference === null || activeRunning) return undefined
    const timer = setTimeout(() => { releaseCurrent() }, IDLE_RELEASE_MS)
    return () => { clearTimeout(timer) }
  }, [open, reference, activeRunning, releaseCurrent])

  useEffect(() => {
    if (!open || activeSessionId === null || reference === null) return
    const pending = pendingRef.current
    if (pending === null || pending.sessionId !== activeSessionId) return
    pendingRef.current = null
    if (pending.prompt !== undefined) {
      if (pending.append === true) appendSessionDraft(ctx, activeSessionId, pending.prompt, pending.quoteSummary)
      else seedSessionDraft(ctx, activeSessionId, pending.prompt)
    }
    focusSessionInput(ctx, activeSessionId)
  }, [ctx, open, activeSessionId, reference])

  const openNewSession = useCallback(async (hint?: DockTargetHint): Promise<boolean> => {
    if (!canDock) return false
    const seq = ++opSeqRef.current
    pendingRef.current = null
    initialSeedRef.current = null
    setOpenState(true)
    setBusy(true)
    setFailed(false)
    const created = await createAgentSession(ctx, resolveTargetWorkspace(ctx, hint?.sourceSessionId, hint?.cwd))
    if (!isCurrentOp(seq)) return false
    setBusy(false)
    if (!created.ok) {
      setFailed(true)
      return false
    }
    if (!retainFor(created.sessionId)) {
      setFailed(true)
      return false
    }
    activeIdRef.current = created.sessionId
    pendingRef.current = { sessionId: created.sessionId }
    setSessionIds(prev => prependBounded(prev, created.sessionId))
    setActiveSessionId(created.sessionId)
    return true
  }, [canDock, ctx, isCurrentOp, retainFor, setOpenState])

  const toggleDock = useCallback((hint?: DockTargetHint): void => {
    if (!canDock) return
    if (openRef.current) {
      invalidatePendingOp()
      setOpenState(false)
      return
    }
    setFailed(false)
    const currentId = activeIdRef.current
    if (currentId !== null && sessionExists(ctx, currentId) && retainFor(currentId)) {
      invalidatePendingOp()
      pendingRef.current = { sessionId: currentId }
      setOpenState(true)
      return
    }
    void openNewSession(hint)
  }, [canDock, ctx, invalidatePendingOp, openNewSession, retainFor, setOpenState])

  const openWithBrief = useCallback(async (request: DockBriefRequest): Promise<DockBriefOutcome> => {
    if (!canDock) return { ok: false, appended: false }
    setFailed(false)
    const currentId = activeIdRef.current
    if (currentId !== null && sessionExists(ctx, currentId)) {
      const wasRetained = refRef.current !== null
      if (wasRetained && openRef.current) {
        if (!appendLiveDraft(ctx, currentId, request.prompt, request.quoteSummary)) {
          return { ok: false, appended: false }
        }
        initialSeedRef.current = null
        focusSessionInput(ctx, currentId)
        return { ok: true, appended: true }
      }
      if (retainFor(currentId)) {
        invalidatePendingOp()
        initialSeedRef.current = null
        const applied = wasRetained && appendLiveDraft(ctx, currentId, request.prompt, request.quoteSummary)
        pendingRef.current = applied
          ? { sessionId: currentId }
          : { sessionId: currentId, prompt: request.prompt, quoteSummary: request.quoteSummary, append: true }
        setOpenState(true)
        return { ok: true, appended: true }
      }
    }

    const seq = ++opSeqRef.current
    pendingRef.current = null
    setBusy(true)
    const created = await createAgentSession(ctx, resolveTargetWorkspace(ctx, request.sourceSessionId, request.cwd))
    if (!isCurrentOp(seq)) return { ok: false, appended: false }
    setBusy(false)
    if (!created.ok) {
      if (created.reason === 'unavailable') {
        const copied = await copyAgentBrief(request.prompt)
        if (!isCurrentOp(seq)) return { ok: false, appended: false }
        if (copied.ok) return { ok: true, appended: false, copied: true }
      }
      setFailed(true)
      return { ok: false, appended: false }
    }
    const seeded = seedSessionDraft(ctx, created.sessionId, request.prompt)
    if (!retainFor(created.sessionId)) {
      setFailed(true)
      return { ok: false, appended: false }
    }
    activeIdRef.current = created.sessionId
    initialSeedRef.current = request.promptWithTools === undefined
      ? null
      : { sessionId: created.sessionId, snapshotPrompt: request.prompt, toolsPrompt: request.promptWithTools }
    pendingRef.current = seeded
      ? { sessionId: created.sessionId }
      : { sessionId: created.sessionId, prompt: request.prompt }
    setSessionIds(prev => prependBounded(prev, created.sessionId))
    setActiveSessionId(created.sessionId)
    setOpenState(true)
    return { ok: true, appended: false }
  }, [canDock, ctx, invalidatePendingOp, isCurrentOp, retainFor, setOpenState])

  const adoptSession = useCallback((sessionId: string, adoptOptions?: AdoptSessionOptions): boolean => {
    if (!canDock) return false
    if (!retainFor(sessionId)) return false
    invalidatePendingOp()
    setFailed(false)
    if (adoptOptions?.dismissBanner === true) setToolsBannerDismissed(true)
    activeIdRef.current = sessionId
    initialSeedRef.current = null
    pendingRef.current = adoptOptions?.fallbackPrompt === undefined
      ? { sessionId }
      : { sessionId, prompt: adoptOptions.fallbackPrompt }
    setSessionIds(prev => prependBounded(prev, sessionId))
    setActiveSessionId(sessionId)
    setOpenState(true)
    return true
  }, [canDock, invalidatePendingOp, retainFor, setOpenState])

  const selectSession = useCallback((sessionId: string): void => {
    if (!canDock) return
    if (!sessionExists(ctx, sessionId)) {
      setSessionIds(prev => prev.filter(id => id !== sessionId))
      return
    }
    if (!retainFor(sessionId)) return
    invalidatePendingOp()
    setFailed(false)
    activeIdRef.current = sessionId
    initialSeedRef.current = null
    pendingRef.current = { sessionId }
    setActiveSessionId(sessionId)
    setOpenState(true)
  }, [canDock, ctx, invalidatePendingOp, retainFor, setOpenState])

  const closeDock = useCallback((): void => {
    invalidatePendingOp()
    setOpenState(false)
  }, [invalidatePendingOp, setOpenState])

  const popOutToMain = useCallback((): void => {
    const id = activeIdRef.current
    if (id === null || !openSessionVia(ctx, id)) return
    invalidatePendingOp()
    setOpenState(false)
    releaseCurrent()
  }, [ctx, invalidatePendingOp, releaseCurrent, setOpenState])

  const setWidth = useCallback((next: number): void => {
    const clamped = clampDockWidth(next)
    setWidthState(clamped)
    writeStoredWidth(clamped)
  }, [])

  const dismissToolsBanner = useCallback((): void => {
    setToolsBannerDismissed(true)
  }, [])

  const clearError = useCallback((): void => {
    setFailed(false)
  }, [])

  const upgradeDraftForTools = useCallback((): void => {
    const seed = initialSeedRef.current
    const currentId = activeIdRef.current
    if (seed === null || currentId !== seed.sessionId) return
    initialSeedRef.current = null
    if (readSessionDraftText(ctx, currentId) === seed.snapshotPrompt) {
      seedSessionDraft(ctx, currentId, seed.toolsPrompt)
    }
  }, [ctx])

  const handleWorkspaceSelected = useCallback(async (
    workspaceId: string,
    adopt: (sessionId: string) => void,
  ): Promise<void> => {
    invalidatePendingOp()
    const seq = opSeqRef.current
    const created = await createAgentSession(ctx, { workspaceId })
    if (!created.ok) throw new Error(created.message ?? 'session create failed')
    if (!isCurrentOp(seq)) return
    const nextRef = retainAgentSession(ctx, created.sessionId)
    if (nextRef === null) throw new Error('session retain failed')
    const previousId = activeIdRef.current
    const previousRef = refRef.current
    try {
      adopt(created.sessionId)
    } catch (error) {
      safeRelease(nextRef)
      throw error
    }
    refRef.current = nextRef
    safeRelease(previousRef)
    activeIdRef.current = created.sessionId
    if (initialSeedRef.current !== null && initialSeedRef.current.sessionId === previousId) {
      initialSeedRef.current = { ...initialSeedRef.current, sessionId: created.sessionId }
    }
    pendingRef.current = { sessionId: created.sessionId }
    setReference(nextRef)
    setActiveSessionId(created.sessionId)
    setSessionIds(prev => prependBounded(prev.filter(id => id !== previousId), created.sessionId))
  }, [ctx, invalidatePendingOp, isCurrentOp])

  const host = useMemo(
    () => ({ SessionProvider: options.host.SessionProvider, renderSlot: options.host.renderSlot }),
    [options.host.SessionProvider, options.host.renderSlot],
  )

  return useMemo(() => ({
    mode: options.mode,
    canDock,
    open,
    busy,
    activeSessionId,
    reference,
    sessions,
    anyRunning,
    width,
    toolsBannerDismissed,
    slotName: options.slotName,
    host,
    failed,
    toggleDock,
    openWithBrief,
    adoptSession,
    openNewSession,
    selectSession,
    closeDock,
    popOutToMain,
    setWidth,
    dismissToolsBanner,
    clearError,
    upgradeDraftForTools,
    handleWorkspaceSelected,
  }), [
    options.mode, canDock, open, busy, activeSessionId, reference, sessions, anyRunning,
    width, toolsBannerDismissed, options.slotName, host, failed, toggleDock, openWithBrief,
    adoptSession, openNewSession, selectSession, closeDock, popOutToMain, setWidth,
    dismissToolsBanner, clearError, upgradeDraftForTools, handleWorkspaceSelected,
  ])
}
