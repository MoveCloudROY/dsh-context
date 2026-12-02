import { makeAgentHeads } from '../../../src/client/agentHeads'
import { makeSubagentCost, type SubagentStats } from '../../../src/client/components/statsContext'
import type { ContextTimeline, CostPriceFace, SessionCostRead, SessionCostUsage } from '../../../src/shared/types'
import { TestClientCtx, asClientCtx } from '../helpers/harness'
import { queryAll, text } from '../helpers/kit'

export const COST: SessionCostUsage = {
  'deepseek-official': { 'deepseek-v4-flash': { peak: { uncached: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 } } },
}

export const FACE_FLASH: CostPriceFace = {
  provider: 'deepseek',
  model: 'deepseek-v4-flash',
  rate: { hit: 0.003, miss: 0.15, write: 0.15, out: 0.6 },
  via: 'direct',
  confidence: 'high',
}

export const FACE_GLM: CostPriceFace = {
  provider: 'zhipuai',
  model: 'glm-5.3-flash',
  rate: { hit: 0.015, miss: 0.075, write: 0, out: 0.25 },
  via: 'direct',
  confidence: 'high',
}

export const OWN_READ: SessionCostRead = { usd: 0.3, ready: true, faces: [FACE_FLASH] }

export const SUB_READ: SessionCostRead = { usd: 0.15, ready: true, faces: [FACE_GLM] }

export const NO_FILES = { reads: 0, writes: 0, searches: 0, images: 0 }
export const NO_COUNTS = { turns: 0, steps: 0, injects: 0, compactions: 0, prunes: 0 }

export function visibleChipsOf(row: HTMLElement): HTMLElement[] {
  return queryAll(row, '.lc-ledger-chip').filter(el => el.closest('.lc-ledger-gauge') === null)
}

export function chipsOf(row: HTMLElement): string[] {
  return visibleChipsOf(row)
    .map(el => (el.querySelector('.lc-ledger-chip-label')?.textContent ?? '') + (el.querySelector('b')?.textContent ?? ''))
}

export function costCellsOf(container: HTMLElement): string[] {
  return queryAll(container, '.lc-ledger-team .lc-strip-cell').map(el =>
    (el.querySelector('i')?.textContent ?? '') + (el.querySelector('.lc-strip-pair')?.textContent ?? ''),
  )
}

export function costTipOf(container: HTMLElement, scope: 'team' | 'own' | 'sub'): string {
  const index = scope === 'team' ? 0 : scope === 'own' ? 1 : 2
  return text(queryAll(container, '.lc-ledger-team .lc-stat-tip')[index])
}

export function head(cost?: SessionCostUsage, costRead?: SessionCostRead): ContextTimeline {
  return {
    ok: true,
    contextWindow: 1000,
    current: { system: 10, tools: 10, user: 80, inject: 0, skill: 0, assistant: 0, tool: 0, total: 100 },
    requests: [],
    events: [],
    nodes: [],
    droppedNodes: 0,
    archive: [],
    ...(cost !== undefined ? { cost } : {}),
    ...(costRead !== undefined ? { costRead } : {}),
  }
}

export class FakeSessions {
  private listeners = new Set<() => void>()
  state: unknown
  constructor(byId: Record<string, unknown>) {
    this.state = { byId }
  }
  readonly list = {
    getSnapshot: (): unknown => this.state,
    subscribe: (fn: () => void): (() => void) => {
      this.listeners.add(fn)
      return () => { this.listeners.delete(fn) }
    },
  }
  setState(byId: Record<string, unknown>): void {
    this.state = { byId }
    for (const fn of this.listeners) fn()
  }
}

export function makeSeat(byId: Record<string, unknown>): { seat: (sessionId: string | undefined) => SubagentStats; face: FakeSessions } {
  const face = new FakeSessions(byId)
  const ctx = new TestClientCtx({ services: { sessions: face } })
  return { seat: makeSubagentCost(asClientCtx(ctx), makeAgentHeads()), face }
}

export function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
