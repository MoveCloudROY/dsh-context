import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, createElement as h, useState } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { AnalysisReturnBar } from '../../../src/client/components/analysisReturnBar'
import { AnalysisView, makeAnalysisView } from '../../../src/client/components/analysisView'
import { disposeRetention } from '../../../src/client/retention'
import { createContextSettings } from '../../../src/client/settings'
import { currentAnalysisReturn, takeContextFocusRequest } from '../../../src/client/viewFocus'
import type { AnalysisPart, SemanticAiResponse, SemanticsAnalysis } from '../../../src/shared/analysis'
import { asClientCtx, TestClientCtx } from '../helpers/harness'
import { click, makeKit, mount, query, queryAll, text } from '../helpers/kit'
import { buttonByText, makeView, projectionsFor, richTimeline, settingsWith, T0 } from './contextViewHarness'

const kit = makeKit()

function buttonStarting(container: ParentNode, prefix: string): HTMLElement {
  const hit = queryAll(container, 'button').find(b => text(b).startsWith(prefix))
  if (hit === undefined) throw new Error(`button not found starting with: ${prefix}`)
  return hit
}

const semantics: SemanticsAnalysis = {
  totalTokens: 1000,
  reasoningTokens: 400,
  answerTokens: 200,
  stepCount: 4,
  interactionCount: 2,
  effectiveShare: 0.65,
  reworkWasteShare: 0.35,
  digestBytes: 2400,
  compactions: [10],
  categories: {
    progress: { tokens: 500, reasoningTokens: 180, steps: 2, share: 0.5 },
    rework: { tokens: 250, reasoningTokens: 120, steps: 1, share: 0.25 },
    explore: { tokens: 150, reasoningTokens: 40, steps: 1, share: 0.15 },
    waste: { tokens: 100, reasoningTokens: 60, steps: 0, share: 0.1 },
  },
  interactions: [
    {
      index: 1, seq: 1, startSeq: 1, endSeq: 8, prompt: 'Optimize kernel ops', intent: 'goal', category: 'progress',
      tokens: 650, reasoningTokens: 220, answerTokens: 150, steps: 2, toolCalls: 2, errors: 0,
      tools: ['view_file', 'replace_file_content'], paths: ['/repo/kernel.cu'], share: 0.65,
    },
    {
      index: 2, seq: 9, startSeq: 9, endSeq: 15, prompt: 'Fix shared memory error', intent: 'correction', category: 'rework',
      tokens: 350, reasoningTokens: 180, answerTokens: 50, steps: 2, toolCalls: 2, errors: 2,
      tools: ['bash'], paths: ['/repo/test_kernel.py'], share: 0.35,
    },
  ],
  steps: [
    {
      seq: 1, step: 1, interactionIndex: 1, category: 'explore', tokens: 150, reasoningTokens: 40, answerTokens: 20,
      toolCalls: 1, errors: 0, tools: ['view_file'], paths: ['/repo/kernel.cu'], snippet: 'Reading kernel.cu',
    },
    {
      seq: 5, step: 2, interactionIndex: 1, category: 'progress', tokens: 500, reasoningTokens: 180, answerTokens: 130,
      toolCalls: 1, errors: 0, tools: ['replace_file_content'], paths: ['/repo/kernel.cu'], snippet: 'Updating block size',
    },
    {
      seq: 10, step: 3, interactionIndex: 2, category: 'rework', tokens: 200, reasoningTokens: 100, answerTokens: 30,
      toolCalls: 1, errors: 1, tools: ['bash'], paths: ['/repo/test_kernel.py'],
      snippet: 'Running pytest', errorSnippet: 'RuntimeError: shared mem limit exceeded',
    },
    {
      seq: 15, step: 4, interactionIndex: 2, category: 'waste', tokens: 150, reasoningTokens: 80, answerTokens: 20,
      toolCalls: 1, errors: 1, tools: ['bash'], paths: ['/repo/test_kernel.py'],
      snippet: 'Retrying pytest unchanged', errorSnippet: 'RuntimeError: shared mem limit exceeded',
    },
  ],
}

const firstTask = { id: 'task', title: 'Verify kernel', status: 'in_progress', createdSeq: 4, startSeq: 5, elapsedMs: 2000, tokens: 200, steps: 2 }
const cot = {
  cotFidelity: 'plaintext', reasoningTokens: 400, answerTokens: 200, toolCalls: 4,
  reasoningToAnswerRatio: 2, reasoningPerToolCall: 100,
  planAlignmentRate: 0.75, errorRecoveryRate: 0.5, compactionForgettingRate: 0,
  withinStepRepeatRate: 0.1, adjacentStepRepeatRate: 0.05, backtrackSignals: 1, toolErrorLoops: 1,
  findings: [
    { seq: 10, step: 3, kind: 'tool-error-loop' },
    { seq: 15, step: 4, kind: 'tool-error-loop' },
    { seq: 5, step: 2, kind: 'plan-drift' },
  ],
  steps: [
    { seq: 10, step: 3, reasoningTokens: 100, answerTokens: 30, toolCalls: 1, withinStepRepeatRate: 0.42, adjacentStepRepeatRate: 0.1, backtrackSignals: 0, planReferences: 1, matchedPlanReferences: 1 },
  ],
}

const fullParts: Record<AnalysisPart, unknown> = {
  cot,
  semantics,
  skills: {
    distinctSkills: 1, loads: 2, reloadsAfterCompaction: 1, residencyTokens: 100,
    rows: [{ name: 'review', loadedSeq: 2, utilization: 'active', residencyTokens: 100, roi: 0.001, before: { rate: null }, after: { rate: 1 } }],
    findings: [{ kind: 'reload-after-compaction', name: 'review', loadedSeq: 3 }],
  },
  taskFlow: {
    taskCount: 2, phaseCount: 6, reworkCycles: 2, unverifiedChanges: 1, contextSamples: 0,
    phases: ['explore', 'plan', 'implement', 'verify', 'fix', 'deliver'].map((phase, i) => ({
      phase, startSeq: i + 1, endSeq: i + 2, elapsedMs: (i + 1) * 1000, tokens: (i + 1) * 100, steps: 1,
    })),
    transitions: [{ from: 'verify', to: 'fix', count: 3 }, { from: 'explore', to: 'implement', count: 5 }],
    tasks: [firstTask, { ...firstTask, id: 'other', title: 'Write report', createdSeq: 6, startSeq: undefined }],
    findings: [{ kind: 'rework-loop', seq: 10, cycles: 3 }, { kind: 'unverified-changes', seq: 5, changes: 2 }],
  },
  delegation: {
    branchCount: 3, peakConcurrency: 2, serialWaitMs: 90_000, overlapRate: 0.58,
    reviewLoopCount: 2, completedReviewLoopCount: 1, findingCount: 2,
    analyzedChildCount: 3, totalChildCount: 3,
    concurrency: [{ time: T0, active: 1 }, { time: T0 + 10_000, active: 2 }, { time: T0 + 50_000, active: 0 }],
    branches: [
      {
        source: 'codex', harness: 'codex', dispatchSeq: 8, dispatchedAt: T0, finishedAt: T0 + 12_000, durationMs: 12_000,
        label: 'Inspect shared_mem', childId: 'ext:codex:child-1', status: 'completed',
        childTokens: 184_000, repeatedExplorationRate: 0.46, briefToOutputRatio: 2,
      },
      {
        source: 'codex', harness: 'codex', dispatchSeq: 9, dispatchedAt: T0 + 25_000, finishedAt: T0 + 35_000, durationMs: 10_000,
        childId: 'ext:codex:child-2', status: 'failed', childTokens: 40_000,
      },
      {
        source: 'claude', dispatchSeq: 10, dispatchedAt: T0 + 36_000, finishedAt: T0 + 42_000, durationMs: 6_000,
        label: 'Check precision', status: 'completed', childTokens: 96_000, repeatedExplorationRate: 0.12,
      },
    ],
    reviewLoops: [],
    findings: [{ kind: 'failed', dispatchSeq: 9, childId: 'ext:codex:child-2' }],
  },
}

function stubBundle(
  override: Partial<Record<AnalysisPart, unknown>> | null = fullParts,
  aiReply?: SemanticAiResponse | Error,
) {
  const fetch = vi.fn((route: string, init: RequestInit) => {
    if (route.endsWith('/analysis/semantic')) {
      if (aiReply instanceof Error) return Promise.reject(aiReply)
      const req = JSON.parse(String(init.body)) as { sessionId: string; prompt: string; force?: boolean }
      return Promise.resolve(Response.json({
        ok: true,
        value: aiReply ?? {
          status: 'ok',
          sessionId: req.sessionId,
          prompt: req.prompt,
          cached: req.force !== true,
          digestBytes: 2400,
          provider: 'deepseek',
          model: 'deepseek-chat',
          categories: [
            { id: 'cuda', label: 'CUDA Kernel', color: '#0d9488', description: 'kernel work', tokens: 650, reasoningTokens: 220, steps: 2, share: 0.65 },
            { id: 'debug', label: 'Debugging', color: '#dc2626', tokens: 350, reasoningTokens: 180, steps: 2, share: 0.35 },
          ],
          interactions: [
            { index: 1, categoryId: 'cuda', reason: 'kernel opt' },
            { index: 2, categoryId: 'debug', reason: 'smem fix' },
          ],
          steps: [
            { seq: 1, categoryId: 'cuda' },
            { seq: 5, categoryId: 'cuda' },
            { seq: 10, categoryId: 'debug' },
            { seq: 15, categoryId: 'debug' },
          ],
        } satisfies SemanticAiResponse,
      }))
    }
    if (!route.endsWith('/analysis')) return Promise.resolve(new Response(null, { status: 404 }))
    const request = JSON.parse(String(init.body)) as { sessionId: string; parts: AnalysisPart[] }
    if (override === null) return Promise.resolve(Response.json({ ok: true, value: null }))
    const out: Record<string, unknown> = {}
    for (const part of request.parts) {
      if (override[part] !== undefined) out[part] = override[part]
    }
    return Promise.resolve(Response.json({
      ok: true,
      value: { version: 1, sessionId: request.sessionId, revision: 'r1', parts: out },
    }))
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

afterEach(() => {
  disposeRetention()
  localStorage.clear()
  vi.unstubAllGlobals()
})

test('renders unified overview in one fetch with zero auto AI calls, supports rule buckets, on-demand AI, and P2 evidence preview', async () => {
  const fetch = stubBundle()
  const jump = vi.fn()
  const m = await mount(h(AnalysisView, { sessionId: 'analysis', t: kit.t, onJump: jump }))

  expect(fetch).toHaveBeenCalledTimes(2)
  expect(fetch.mock.calls[0][0]).toBe('api/dsh-context/analysis')
  expect(fetch.mock.calls[1][0]).toBe('api/dsh-context/analysis')
  expect(text(m.container)).toContain('1. User Interaction & Semantic Reasoning Breakdown')
  expect(text(m.container)).toContain('2. Agent Dead Loops & Rework')
  expect(text(m.container)).toContain('65.0%')
  expect(text(m.container)).toContain('50.0%')
  expect(text(m.container)).toContain('75.0%')
  expect(text(m.container)).toContain('Optimize kernel ops')
  expect(text(m.container)).toContain('Fix shared memory error')
  expect(text(query(m.container, '[data-testid="analysis-evidence-preview"]'))).toContain('RuntimeError: shared mem limit exceeded')

  await click(buttonByText(m.container, 'By category'))
  expect(text(m.container)).toContain('Forward progress')
  await click(buttonByText(m.container, 'By interaction'))

  await click(buttonByText(m.container, 'Rule buckets'))
  const bar = query(m.container, '[data-testid="semantic-rules-bar"]')
  const inputs = queryAll(bar, 'input') as HTMLInputElement[]
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    set?.call(inputs[0], 'CUDA')
    inputs[0].dispatchEvent(new Event('input', { bubbles: true }))
    set?.call(inputs[1], 'kernel, shared_mem')
    inputs[1].dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click(query(bar, 'button[type="submit"]'))
  expect(text(m.container)).toContain('CUDA')
  expect(fetch).toHaveBeenCalledTimes(2)

  await click(query(bar, '.lc-an-chip-x'))
  expect(fetch).toHaveBeenCalledTimes(2)

  await click(buttonByText(m.container, 'AI semantic'))
  expect(fetch).toHaveBeenCalledTimes(2)
  const aiBar = query(m.container, '[data-testid="semantic-ai-bar"]')
  await click(query(aiBar, '.lc-an-preset-chip'))
  await click(query(aiBar, 'button[type="submit"]'))
  expect(fetch).toHaveBeenCalledTimes(3)
  expect(fetch.mock.calls[2][0]).toBe('api/dsh-context/analysis/semantic')
  expect(text(m.container)).toContain('CUDA Kernel')
  expect(text(m.container)).toContain('deepseek-chat')

  await click(query(m.container, '.lc-an-inter-row'))
  expect(text(m.container)).toContain('Interaction #1')
  await click(query(m.container, '.lc-an-inter-row'))
  await click(query(m.container, '.lc-an-inter-row'))
  await click(query(m.container, '.lc-an-filter-chip'))

  await click(buttonStarting(m.container, 'Critical'))
  await click(buttonStarting(m.container, 'Low'))
  expect(text(m.container)).toContain('No dead loops or rework findings')
  await click(buttonStarting(m.container, 'All'))

  await m.unmount()
})

test('handles AI semantic no-model, parse-failed, llm-error, and network errors gracefully', async () => {
  for (const [status, expected, error] of [
    ['no-model', 'No configured DSH model available', undefined],
    ['parse-failed', 'did not return valid structured categories', undefined],
    ['llm-error', 'Model error: boom', 'boom'],
    ['llm-error', 'Model error:', undefined],
  ] as const) {
    stubBundle(fullParts, {
      status, sessionId: 'analysis', prompt: 'x', cached: false, digestBytes: 100,
      ...(error === undefined ? {} : { error }),
      categories: [], interactions: [], steps: [],
    })
    const m = await mount(h(AnalysisView, { sessionId: 'analysis', t: kit.t, onJump: vi.fn() }))
    await click(buttonByText(m.container, 'AI semantic'))
    const aiBar = query(m.container, '[data-testid="semantic-ai-bar"]')
    await click(query(aiBar, '.lc-an-preset-chip'))
    await click(query(aiBar, 'button[type="submit"]'))
    expect(text(aiBar)).toContain(expected)
    await m.unmount()
    disposeRetention()
  }

  stubBundle(fullParts, new Error('offline'))
  const m = await mount(h(AnalysisView, { sessionId: 'analysis', t: kit.t, onJump: vi.fn() }))
  await click(buttonByText(m.container, 'AI semantic'))
  const aiBar = query(m.container, '[data-testid="semantic-ai-bar"]')
  await click(query(aiBar, '.lc-an-preset-chip'))
  await click(query(aiBar, 'button[type="submit"]'))
  expect(text(aiBar)).toContain('AI semantic extraction request failed')
  await m.unmount()
})

test('round-trip jump from P2 evidence to Context renders return bar, supports stepping and Alt+ArrowLeft, and restores Analysis state', async () => {
  stubBundle()
  const sessionId = 'roundtrip'
  const returned = vi.fn()
  const jumped = vi.fn()

  const a = await mount(h(AnalysisView, { sessionId, t: kit.t, onJump: jumped }))
  await click(buttonStarting(a.container, 'Loops & Rework'))
  await click(buttonByText(a.container, 'Locate in context ↗'))

  expect(jumped).toHaveBeenCalledOnce()
  expect(takeContextFocusRequest(sessionId)).toEqual({ mode: 'step', seq: 10, overview: false })
  expect(currentAnalysisReturn(sessionId)?.subView).toBe('loops')
  await a.unmount()

  const bar = await mount(h(AnalysisReturnBar, { sessionId, t: kit.t, onReturn: returned }))
  expect(text(bar.container)).toContain('From analysis: Step #3 · Repeated tool error (1 / 5)')
  await click(buttonByText(bar.container, 'Next ›'))
  expect(takeContextFocusRequest(sessionId)).toEqual({ mode: 'step', seq: 10, overview: false })
  expect(text(bar.container)).toContain('(2 / 5)')
  await click(buttonByText(bar.container, 'Next ›'))
  expect(takeContextFocusRequest(sessionId)).toEqual({ mode: 'step', seq: 15, overview: false })
  await click(buttonByText(bar.container, '‹ Prev'))
  expect(text(bar.container)).toContain('(2 / 5)')

  await act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true }))
  })
  expect(returned).toHaveBeenCalledOnce()
  expect(currentAnalysisReturn(sessionId)).toBeNull()
  await bar.unmount()

  const restored = await mount(h(AnalysisView, { sessionId, t: kit.t, onJump: jumped }))
  expect(buttonStarting(restored.container, 'Loops & Rework').getAttribute('aria-pressed')).toBe('true')
  await restored.unmount()
})

test('an analysis jump exits automatic overview in ContextView and renders the docked return bar', async () => {
  const sessionId = 'long-analysis'
  const targetSeq = 10
  stubBundle()
  const data = richTimeline()
  const requests = Array.from({ length: 101 }, (_, index) => ({
    ...data.requests[0], seq: index + 1, step: index + 1, time: T0 + index * 1000,
  }))
  const onReturn = vi.fn()
  const Context = makeView(new TestClientCtx())
  const context = await mount(h(Context, {
    sessionId,
    useProjection: projectionsFor(richTimeline({ requests })),
    onReturnAnalysis: onReturn,
  }))
  const overview = () => buttonByText(context.container, kit.t('timeline.overview'))
  expect(overview().classList.contains('lc-gran-on')).toBe(true)

  const analysis = await mount(h(AnalysisView, { sessionId, t: kit.t, onJump: vi.fn() }))
  await click(buttonByText(analysis.container, 'Locate in context ↗'))
  expect(overview().classList.contains('lc-gran-on')).toBe(false)
  expect(query(context.container, '.lc-bar-selected').getAttribute('data-seq')).toBe(String(targetSeq))
  expect(text(query(context.container, '.lc-analysis-return'))).toContain('Back to analysis')
  await click(query(context.container, '.lc-analysis-return-close'))
  expect(context.container.querySelector('.lc-analysis-return')).toBeNull()
  await analysis.unmount()
  await context.unmount()
})

test('drills into P3 Fleet, P4 Goal Drift, and Skills sub-views with filters, sorting, and child session open', async () => {
  stubBundle()
  const jump = vi.fn()
  const openChild = vi.fn()
  const m = await mount(h(AnalysisView, { sessionId: 'analysis', t: kit.t, onJump: jump, onOpenSession: openChild }))

  await click(buttonByText(m.container, 'Open fleet analysis →'))
  expect(text(m.container)).toContain('Analyzed 3 / 3 children')
  expect(text(m.container)).toContain('Inspect shared_mem')
  await click(buttonStarting(m.container, 'Failed'))
  expect(queryAll(m.container, '.lc-an-fleet-row')).toHaveLength(1)
  await click(buttonStarting(m.container, 'All'))
  await click(query(m.container, '.lc-an-fleet-actions button:last-child'))
  expect(openChild).toHaveBeenCalledWith('ext:codex:child-2', 'child-2')

  await click(buttonStarting(m.container, 'Goal Drift'))
  expect(text(m.container)).toContain('Verify → Fix')
  await click(buttonByText(m.container, 'By time'))
  await click(buttonByText(m.container, 'By tokens'))

  await click(buttonStarting(m.container, 'Skills'))
  expect(text(m.container)).toContain('Tool success — → 100.0%')
  await click(buttonByText(m.container, 'Jump to step'))
  expect(jump).toHaveBeenCalledOnce()
  await m.unmount()
})

test('analysis css uses container queries and bounded lists with zero viewport media queries', () => {
  const css = readFileSync(join(process.cwd(), 'src/client/styles/analysis.css'), 'utf8')
  expect(css).not.toMatch(/@media\b/)
  expect(css).toMatch(/container:\s*lc-analysis\s*\/\s*inline-size;/)
  expect(css).toMatch(/container:\s*lc-analysis-card\s*\/\s*inline-size;/)
  expect(css).toMatch(/\.lc-analysis-return\s*\{/)
})

test('keys the native seat, waits for compatibility marker, handles load errors, and opens Context or sidebar', async () => {
  const fetch = stubBundle()
  const openTab = vi.fn()
  const ctx = new TestClientCtx({ services: { sidebarRight: { openTab } } })
  const Native = makeAnalysisView(asClientCtx(ctx), kit, createContextSettings())
  const m = await mount(h(Native, {}))
  expect(text(m.container)).toBe('')
  await m.update(h(Native, { sessionId: 'old', useProjection: (_key, select) => select?.(undefined) }))
  expect(query(m.container, '[aria-busy=true]')).toBeDefined()
  await m.update(h(Native, { sessionId: 'old', useProjection: (_key, select) => select?.({ unsupported: { current: '0.1.7', minimum: '0.2.0-rc.2' } }) }))
  expect(text(m.container)).toContain('v0.2.0-rc.2')
  expect(fetch).not.toHaveBeenCalled()

  await m.update(h(Native, { sessionId: 'native' }))
  await click(buttonByText(m.container, 'Locate in context ↗'))
  expect(openTab).toHaveBeenCalledTimes(1)
  expect(takeContextFocusRequest('native')).toEqual({ mode: 'step', seq: 10, overview: false })

  const picked = vi.fn()
  const shell = (seat: boolean) => h('div', { 'data-conversation-scroll': '' },
    h('button', { role: 'tab', onClick: picked }, 'Context'),
    h(Native, {
      sessionId: 'supported',
      ...(seat ? {
        useProjection: (key: string, select?: (value: unknown) => unknown) => {
          const [value] = useState({ ok: true })
          expect(key).toBe('contextTimeline')
          return select?.(value)
        },
      } : {}),
    }),
  )
  await m.update(shell(false))
  await m.update(shell(true))
  expect(query(m.container, '[data-conversation-scroll]').hasAttribute('data-lc-surface')).toBe(true)
  await click(query(m.container, '[data-conversation-scroll]'))
  await click(buttonByText(m.container, 'Locate in context ↗'))
  expect(picked).toHaveBeenCalledTimes(1)
  await m.unmount()
})

test('exercises pulse hover/click, group chip selection, KPI navigation, fleet search/sort/gantt, drift/skills empty & error states, and return bar fallback', async () => {
  stubBundle()
  const jump = vi.fn()
  const openChild = vi.fn()
  const m = await mount(h(AnalysisView, { sessionId: 'full-ui', t: kit.t, onJump: jump, onOpenSession: openChild }))

  const pulseBars = queryAll(m.container, '.lc-an-pulse-bar')
  await act(async () => {
    pulseBars[0].dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
  })
  expect(text(query(m.container, '.lc-an-pulse-tip'))).toContain('Step #1')
  await act(async () => {
    ;(pulseBars[2] as HTMLElement).focus()
  })
  expect(text(query(m.container, '.lc-an-pulse-tip'))).toContain('Step #3')
  await click(pulseBars[2])
  await click(pulseBars[0])
  expect(jump).toHaveBeenCalledOnce()

  await click(query(m.container, '.lc-an-bracket'))
  expect(text(m.container)).toContain('Clear filter')
  await click(query(m.container, '.lc-an-bracket'))
  await click(query(m.container, '.lc-an-bracket'))
  await click(buttonByText(m.container, 'Clear filter'))

  const stepChips = queryAll(m.container, '.lc-an-step-chip')
  if (stepChips.length > 1) await click(stepChips[1])
  const groupHeads = queryAll(m.container, '.lc-an-group-head')
  if (groupHeads.length > 1) await click(groupHeads[1])

  await click(buttonByText(m.container, 'AI semantic'))
  const aiBar = query(m.container, '[data-testid="semantic-ai-bar"]')
  const aiInput = query(aiBar, 'input') as HTMLInputElement
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    set?.call(aiInput, 'custom lens')
    aiInput.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click(query(aiBar, 'button[type="submit"]'))
  await click(buttonByText(m.container, 'By category'))
  expect(text(m.container)).toContain('kernel work')
  await click(buttonByText(m.container, 'By interaction'))
  await click(buttonByText(aiBar, 'Re-extract'))
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    set?.call(aiInput, '')
    aiInput.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click(buttonByText(aiBar, 'Re-extract'))

  await click(buttonByText(m.container, 'Rule buckets'))
  const ruleBar = query(m.container, '[data-testid="semantic-rules-bar"]')
  await act(async () => {
    query(ruleBar, 'form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  })

  const kpis = queryAll(m.container, '.lc-an-kpi')
  await click(kpis[0])
  await click(queryAll(m.container, '.lc-an-pulse-bar')[2])
  expect(buttonStarting(m.container, 'Loops & Rework').getAttribute('aria-pressed')).toBe('true')
  await click(buttonByText(m.container, 'Overview'))
  await click(queryAll(m.container, '.lc-an-kpi')[1])
  await click(buttonByText(m.container, 'Overview'))
  await click(queryAll(m.container, '.lc-an-kpi')[2])
  await click(query(m.container, '.lc-an-gantt-bar'))
  await click(query(m.container, '.lc-an-fleet-actions button:first-child'))

  const search = query(m.container, '.lc-an-input-search') as HTMLInputElement
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    set?.call(search, 'zzzz-no-match')
    search.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(text(m.container)).toContain('No matching subagents.')
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    set?.call(search, '')
    search.dispatchEvent(new Event('input', { bubbles: true }))
    const sel = query(m.container, '.lc-an-select') as HTMLSelectElement
    sel.value = 'tokens'
    sel.dispatchEvent(new Event('change', { bubbles: true }))
  })

  await click(buttonByText(m.container, 'Overview'))
  await click(buttonByText(m.container, 'Open drift analysis →'))
  await click(buttonByText(m.container, 'Overview'))
  await click(queryAll(m.container, '.lc-an-kpi')[3])
  await click(query(m.container, '[data-analysis-part="taskFlow"] .lc-analysis-action'))
  const taskJump = queryAll(m.container, '[data-analysis-part="taskFlow"] .lc-analysis-action').at(-1)
  if (taskJump !== undefined) await click(taskJump)
  await m.unmount()

  const emptyParts: Record<AnalysisPart, unknown> = {
    cot: { ...cot, cotFidelity: 'none', findings: [{ seq: 99, kind: 'plan-drift' }], steps: [] },
    semantics: { ...semantics, stepCount: 0, totalTokens: 0, interactions: [], steps: [], compactions: [] },
    skills: { distinctSkills: 0, loads: 0, reloadsAfterCompaction: 0, residencyTokens: 0, rows: [], findings: [] },
    taskFlow: { taskCount: 0, phaseCount: 0, reworkCycles: 0, unverifiedChanges: 0, contextSamples: 0, tasks: [], phases: [], transitions: [], findings: [] },
    delegation: {
      branchCount: 0, peakConcurrency: 0, serialWaitMs: 0, overlapRate: 0,
      reviewLoopCount: 0, completedReviewLoopCount: 0, findingCount: 0,
      concurrency: [], branches: [], reviewLoops: [], findings: [],
    },
  }
  stubBundle(emptyParts)
  const emptyView = await mount(h(AnalysisView, { sessionId: 'empty-ui', t: kit.t, onJump: vi.fn() }))
  expect(text(emptyView.container)).toContain('No inline excerpt available')
  await click(buttonStarting(emptyView.container, 'Fleet Efficiency'))
  expect(text(emptyView.container)).toContain('No delegations recorded.')
  await click(buttonStarting(emptyView.container, 'Goal Drift'))
  expect(text(emptyView.container)).toContain('No tasks or phases recorded.')
  await click(buttonStarting(emptyView.container, 'Skills'))
  expect(text(emptyView.container)).toContain('No skills were loaded.')
  await emptyView.unmount()

  const partialTaskAndBadges: Record<AnalysisPart, unknown> = {
    ...fullParts,
    cot: { ...cot, planAlignmentRate: null, findings: [{ seq: 99, kind: 'plan-drift' }, { seq: 20, kind: 'plan-drift' }], steps: [] },
    semantics: {
      ...semantics,
      compactions: [999],
      steps: [
        { seq: 20, interactionIndex: 1, category: 'progress', tokens: 50, reasoningTokens: 0, answerTokens: 50, toolCalls: 0, errors: 0, tools: [], paths: [] },
        { seq: 21, interactionIndex: 1, category: 'progress', tokens: 40, reasoningTokens: 0, answerTokens: 40, toolCalls: 0, errors: 0, tools: [], paths: [] },
        { seq: 22, interactionIndex: 1, category: 'progress', tokens: 30, reasoningTokens: 0, answerTokens: 30, toolCalls: 0, errors: 0, tools: [], paths: [] },
      ],
    },
    taskFlow: undefined,
    skills: {
      distinctSkills: 1, loads: 1, reloadsAfterCompaction: 0, residencyTokens: 10,
      rows: [{ name: 's', loadedSeq: 1, utilization: 'unused', residencyTokens: 10, roi: null, before: {}, after: {} }],
      findings: [],
    },
    delegation: {
      ...fullParts.delegation as Record<string, unknown>,
      serialWaitMs: 10_000,
      analyzedChildCount: undefined, totalChildCount: undefined,
      branches: [
        { source: 'antigravity', dispatchSeq: 1, dispatchedAt: T0, status: 'completed', childId: 'ext:antigravity:very-long-identifier-exceeding-24-chars', repeatedExplorationRate: 0.3 },
        { source: 'paseo', dispatchSeq: 2, dispatchedAt: T0 + 100, status: 'pending' },
        { source: 'dsh', dispatchSeq: 3, dispatchedAt: T0 + 200, status: 'completed', childId: 'short-id', repeatedExplorationRate: 0.1 },
      ],
    },
  }
  stubBundle(partialTaskAndBadges)
  const badgeView = await mount(h(AnalysisView, { sessionId: 'badges', t: kit.t, onJump: vi.fn() }))
  expect(text(query(badgeView.container, '.lc-an-bracket'))).toBe('#1')
  await act(async () => {
    ;(query(badgeView.container, '.lc-an-pulse-bar') as HTMLElement).focus()
  })
  await click(buttonByText(badgeView.container, 'Locate in context ↗'))
  await click(buttonStarting(badgeView.container, 'Fleet Efficiency'))
  expect(text(badgeView.container)).toContain('Antigravity')
  expect(text(badgeView.container)).toContain('Paseo')
  expect(text(badgeView.container)).toContain('DSH')
  expect(text(badgeView.container)).toContain('58.0%')
  await click(buttonStarting(badgeView.container, 'Skills'))
  expect(text(badgeView.container)).toContain('—')
  await badgeView.unmount()

  stubBundle({
    cot: { ...cot, findings: [{ seq: 77, kind: 'plan-drift' }] },
    taskFlow: { taskCount: 1, phaseCount: 1, reworkCycles: 0, unverifiedChanges: 0, contextSamples: 0, phases: [{ phase: 'explore', startSeq: 1, endSeq: 2, elapsedMs: 10, tokens: 10, steps: 1 }], transitions: [{ from: 'deliver', to: 'fix', count: 1 }], tasks: [], findings: [] },
    delegation: {
      branchCount: 1, peakConcurrency: 1, serialWaitMs: 0, overlapRate: 0,
      reviewLoopCount: 0, completedReviewLoopCount: 0, findingCount: 0,
      concurrency: [], branches: [{ source: 'paseo', dispatchSeq: 1, dispatchedAt: T0, status: 'pending' }],
      reviewLoops: [], findings: [],
    },
  })
  const onlyCotTf = await mount(h(AnalysisView, { sessionId: 'only-cot-tf', t: kit.t, onJump: vi.fn() }))
  await click(buttonStarting(onlyCotTf.container, 'Fleet Efficiency'))
  expect(text(onlyCotTf.container)).toContain('—')
  await click(buttonStarting(onlyCotTf.container, 'Goal Drift'))
  expect(text(onlyCotTf.container)).toContain('Deliver → Fix')
  await click(buttonByText(onlyCotTf.container, 'Locate in context ↗'))
  await onlyCotTf.unmount()

  stubBundle({ cot: { ...cot, findings: [] }, taskFlow: { taskCount: 1, phaseCount: 1, reworkCycles: 0, unverifiedChanges: 0, contextSamples: 0, phases: [], transitions: [], tasks: [], findings: [] } })
  const noTransitions = await mount(h(AnalysisView, { sessionId: 'no-trans', t: kit.t, onJump: vi.fn() }))
  await click(buttonStarting(noTransitions.container, 'Goal Drift'))
  expect(text(noTransitions.container)).toContain('No plan drift or unverified edits detected.')
  expect(text(noTransitions.container)).toContain('No analysis data yet.')
  await noTransitions.unmount()

  stubBundle(null)
  const nullView = await mount(h(AnalysisView, { sessionId: 'null-ui', t: kit.t, onJump: vi.fn() }))
  expect(text(nullView.container)).toContain('No analysis data yet.')
  await nullView.unmount()

  const errFetch = vi.fn().mockRejectedValueOnce(new Error('fail')).mockRejectedValueOnce(new Error('fail'))
  vi.stubGlobal('fetch', errFetch)
  const errView = await mount(h(AnalysisView, { sessionId: 'err-ui', t: kit.t, onJump: vi.fn() }))
  expect(text(query(errView.container, '[role="alert"]'))).toContain('Analysis failed to load.')
  await errView.unmount()

  let resolveFleet!: (r: Response) => void
  const progFetch = vi.fn((_route: string, init: RequestInit) => {
    const req = JSON.parse(String(init.body)) as { sessionId: string; parts: AnalysisPart[] }
    if (req.parts.length === 1 && req.parts[0] === 'delegation') {
      return new Promise<Response>((r) => { resolveFleet = r })
    }
    return Promise.resolve(Response.json({
      ok: true,
      value: { version: 1, sessionId: req.sessionId, revision: 'r-prog', parts: { cot, semantics, taskFlow: fullParts.taskFlow, skills: fullParts.skills } },
    }))
  })
  vi.stubGlobal('fetch', progFetch)
  const progView = await mount(h(AnalysisView, { sessionId: 'prog-ui', t: kit.t, onJump: vi.fn() }))
  expect(text(progView.container)).toContain('1. User Interaction & Semantic Reasoning Breakdown')
  expect(text(progView.container)).toContain('Loading analysis')
  await click(buttonStarting(progView.container, 'Fleet Efficiency'))
  expect(query(progView.container, '[aria-busy="true"]')).toBeDefined()
  await act(async () => { resolveFleet(Response.json({ ok: false })) })
  expect(text(query(progView.container, '[role="alert"]'))).toContain('Analysis failed to load.')
  await progView.unmount()

  const tabClick = vi.fn()
  const returnFallback = await mount(h('div', null,
    h('button', { role: 'tab', onClick: tabClick }, 'Analysis'),
    h(AnalysisReturnBar, { sessionId: 'fb', t: kit.t }),
  ))
  const { setAnalysisReturn } = await import('../../../src/client/viewFocus')
  await act(async () => {
    setAnalysisReturn({
      sessionId: 'fb', subView: 'overview', severity: 'invalid', interactionIndex: null,
      selectedFindingKey: null, scrollTop: 0, items: [], index: 0,
    })
  })
  expect(returnFallback.container.querySelector('.lc-analysis-return')).toBeNull()
  await act(async () => {
    setAnalysisReturn({
      sessionId: 'fb', subView: 'overview', severity: 'invalid', interactionIndex: null,
      selectedFindingKey: 'k', scrollTop: 0, items: [{ seq: 1, title: 'T', findingKey: 'k' }], index: 0,
    })
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }))
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', altKey: true }))
  })
  await click(query(returnFallback.container, '.lc-analysis-return-btn'))
  expect(tabClick).toHaveBeenCalledOnce()
  await returnFallback.unmount()

  const openSessionMock = vi.fn()
  stubBundle()
  const ctx = new TestClientCtx({ services: { uiWorkspace: { openSession: openSessionMock } } })
  const Native = makeAnalysisView(asClientCtx(ctx), kit, createContextSettings())
  const nat = await mount(h(Native, { sessionId: 'nat-open' }))
  await click(buttonStarting(nat.container, 'Fleet Efficiency'))
  await click(buttonByText(nat.container, 'Open child ↗'))
  expect(openSessionMock).toHaveBeenCalledOnce()
  await nat.unmount()
})

test('drafts the native session, selected loop, drift row, and delegation with their evidence anchors', async () => {
  stubBundle()
  const ctx = new TestClientCtx({
    services: {
      sessions: {
        list: {
          getSnapshot: () => ({ byId: { analysis: { displayTitle: 'Kernel tuning' } } }),
          subscribe: () => () => {},
        },
        create: vi.fn().mockResolvedValue('diagnosis'),
      },
      uiWorkspace: { openSession: vi.fn() },
    },
  })
  const Native = makeAnalysisView(asClientCtx(ctx), kit, settingsWith({ agentTools: 'on' }))
  const m = await mount(h(Native, { sessionId: 'analysis' }))
  const ask = async (scope: ParentNode) => {
    await click(query(scope, '.lc-agent-trigger'))
    return JSON.parse(localStorage.getItem('dsh.conversation.diagnosis') ?? '{}').draft as string
  }
  const session = await ask(query(m.container, '.lc-an-subnav'))
  expect(session).toContain('Title Kernel tuning · Source dsh')
  expect(session).toContain('Steps 4 · Tokens 1000')
  expect(session).toContain('Health')
  const loop = await ask(query(m.container, '.lc-an-evidence'))
  expect(loop).toContain('seq 10 · Step 3')
  expect(loop).toContain('RuntimeError: shared mem limit exceeded')
  await click(buttonStarting(m.container, kit.t('analysis.nav.drift')))
  const driftRows = queryAll(m.container, '[data-analysis-part=taskFlow] .lc-agent-trigger')
  for (const row of driftRows) await click(row)
  expect(driftRows.length).toBeGreaterThan(1)
  await click(buttonStarting(m.container, 'Fleet Efficiency'))
  const rows = queryAll(m.container, '.lc-an-fleet-row')
  const failed = rows.find(row => text(row).includes('child-2'))!
  const finding = await ask(failed)
  expect(finding).toContain('seq 9 · childSessionId ext:codex:child-2')
  expect(finding).toContain('Kind failed')
  const branch = await ask(rows.find(row => text(row).includes('Check precision'))!)
  expect(branch).toContain('seq 10')
  expect(branch).toContain('Finding Check precision · Kind delegation')
  stubBundle(null)
  await m.update(h(Native, { sessionId: 'no-analysis' }))
  const blank = await ask(query(m.container, '.lc-an-subnav'))
  expect(blank).toContain('sessionId no-analysis')
  expect(blank).not.toContain('Health')
})
