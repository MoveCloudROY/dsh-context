import { useEffect, useState } from 'react'
import { registerRetentionCleanup, trimRetentionMap } from './retention'
import { asRecord, type ClientCtx } from './services'
import { SIDEBAR_CONTEXT_KIND } from './sidebar'

export type ContextFocusMode = 'step' | 'turn'

export interface ContextFocusOptions {
  readonly timelineMode?: 'total' | 'delta'
  readonly overview?: boolean
}

export interface ContextFocusRequest {
  readonly seq: number
  readonly mode: ContextFocusMode
  readonly timelineMode?: 'total' | 'delta'
  readonly overview?: boolean
}

const pendingFocus = new Map<string, ContextFocusRequest>()

const focusListeners = new Set<() => void>()

export function requestContextFocus(
  sessionId: string,
  seq: number,
  mode: ContextFocusMode = 'turn',
  options: ContextFocusOptions = {},
): void {
  pendingFocus.set(sessionId, { seq, mode, ...options })
  trimRetentionMap(pendingFocus, 'pendingFocus')
  for (const listener of focusListeners) listener()
}

export function subscribeContextFocus(listener: () => void): () => void {
  focusListeners.add(listener)
  return () => { focusListeners.delete(listener) }
}

export function takeContextFocusRequest(sessionId: string): ContextFocusRequest | null {
  const request = pendingFocus.get(sessionId)
  if (request === undefined) return null
  pendingFocus.delete(sessionId)
  return request
}

export function takeContextFocus(sessionId: string): number | null {
  return takeContextFocusRequest(sessionId)?.seq ?? null
}

export type ContextViewTarget = 'current' | 'timeline' | 'tools' | 'commands' | 'skills'

const pendingView = new Map<string, ContextViewTarget>()

const viewListeners = new Set<() => void>()

export function requestContextView(sessionId: string, target: ContextViewTarget): void {
  pendingView.set(sessionId, target)
  trimRetentionMap(pendingView, 'pendingView')
  for (const listener of viewListeners) listener()
}

export function subscribeContextView(listener: () => void): () => void {
  viewListeners.add(listener)
  return () => { viewListeners.delete(listener) }
}

export function takeContextViewRequest(sessionId: string): ContextViewTarget | null {
  const target = pendingView.get(sessionId)
  if (target === undefined) return null
  pendingView.delete(sessionId)
  return target
}

const memberFocus = new Map<string, string>()

const memberListeners = new Set<() => void>()

export function requestFleetMemberFocus(sessionId: string, memberId: string): void {
  memberFocus.set(sessionId, memberId)
  trimRetentionMap(memberFocus, 'memberFocus')
  for (const listener of memberListeners) listener()
}

export function currentFleetMemberFocus(sessionId: string): string | null {
  return memberFocus.get(sessionId) ?? null
}

function subscribeFleetMemberFocus(listener: () => void): () => void {
  memberListeners.add(listener)
  return () => { memberListeners.delete(listener) }
}

export function useFleetMemberFocus(sessionId: string | undefined): string | null {
  const [id, setId] = useState<string | null>(null)
  useEffect(() => {
    if (sessionId === undefined || sessionId === '') return undefined
    const sync = (): void => { setId(currentFleetMemberFocus(sessionId)) }
    sync()
    return subscribeFleetMemberFocus(sync)
  }, [sessionId])
  return id
}

export type AnalysisSubView = 'overview' | 'semantics' | 'loops' | 'fleet' | 'drift' | 'skills'

export interface AnalysisReturnItem {
  readonly seq: number
  readonly step?: number
  readonly title: string
  readonly tag?: string
  readonly findingKey: string
}

export interface AnalysisReturnState {
  readonly sessionId: string
  readonly subView: AnalysisSubView
  readonly severity: string
  readonly interactionIndex: number | null
  readonly selectedFindingKey: string | null
  readonly scrollTop: number
  readonly items: readonly AnalysisReturnItem[]
  readonly index: number
}

const analysisReturnMap = new Map<string, AnalysisReturnState>()
const analysisRestoreMap = new Map<string, AnalysisReturnState>()
const analysisReturnListeners = new Set<() => void>()

function emitAnalysisReturn(): void {
  for (const listener of analysisReturnListeners) listener()
}

export function setAnalysisReturn(state: AnalysisReturnState): void {
  analysisReturnMap.set(state.sessionId, state)
  trimRetentionMap(analysisReturnMap, 'analysisReturn')
  emitAnalysisReturn()
}

export function currentAnalysisReturn(sessionId: string): AnalysisReturnState | null {
  return analysisReturnMap.get(sessionId) ?? null
}

export function clearAnalysisReturn(sessionId: string): void {
  if (!analysisReturnMap.delete(sessionId)) return
  emitAnalysisReturn()
}

export function stepAnalysisReturn(sessionId: string, delta: -1 | 1): AnalysisReturnItem | null {
  const current = analysisReturnMap.get(sessionId)
  if (current === undefined || current.items.length === 0) return null
  const nextIndex = Math.max(0, Math.min(current.items.length - 1, current.index + delta))
  if (nextIndex === current.index) return null
  const item = current.items[nextIndex]
  analysisReturnMap.set(sessionId, { ...current, index: nextIndex, selectedFindingKey: item.findingKey })
  emitAnalysisReturn()
  requestContextFocus(sessionId, item.seq, 'step', { overview: false })
  return item
}

export function useAnalysisReturn(sessionId: string | undefined): AnalysisReturnState | null {
  const [state, setState] = useState<AnalysisReturnState | null>(null)
  useEffect(() => {
    if (sessionId === undefined || sessionId === '') {
      setState(null)
      return undefined
    }
    const sync = (): void => { setState(currentAnalysisReturn(sessionId)) }
    sync()
    analysisReturnListeners.add(sync)
    return () => { analysisReturnListeners.delete(sync) }
  }, [sessionId])
  return state
}

export function takeAnalysisRestore(sessionId: string): AnalysisReturnState | null {
  const state = analysisRestoreMap.get(sessionId)
  if (state === undefined) return null
  analysisRestoreMap.delete(sessionId)
  return state
}

export function returnToAnalysis(sessionId: string, onReturn: () => void): void {
  const current = analysisReturnMap.get(sessionId)
  if (current !== undefined) {
    analysisRestoreMap.set(sessionId, current)
    trimRetentionMap(analysisRestoreMap, 'analysisRestore')
    analysisReturnMap.delete(sessionId)
    emitAnalysisReturn()
  }
  onReturn()
}

registerRetentionCleanup(() => {
  pendingFocus.clear()
  pendingView.clear()
  memberFocus.clear()
  analysisReturnMap.clear()
  analysisRestoreMap.clear()
  focusListeners.clear()
  viewListeners.clear()
  memberListeners.clear()
  analysisReturnListeners.clear()
})

export function openContextSidebar(ctx: ClientCtx): boolean {
  try {
    const face = asRecord(ctx.get('sidebarRight'))
    if (face === null || typeof face.openTab !== 'function') return false
    ;(face.openTab as (kind: string) => void).call(face, SIDEBAR_CONTEXT_KIND)
    return true
  } catch {
    return false
  }
}

export function activateViewTab(label: string): boolean {
  const tabs = document.querySelectorAll<HTMLButtonElement>('button[role="tab"]')
  for (const tab of tabs) {
    if (tab.textContent.trim() !== label) continue
    if (tab.getAttribute('aria-selected') !== 'true') tab.click()
    return true
  }
  return false
}

export function openFleetView(ctx: ClientCtx, label: string): boolean {
  return activateViewTab(label) || openContextSidebar(ctx)
}
