import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, createElement as h, useState } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { AnalysisView, makeAnalysisView } from '../../../src/client/components/analysisView'
import { disposeRetention } from '../../../src/client/retention'
import { takeContextFocusRequest } from '../../../src/client/viewFocus'
import { ANALYSIS_PARTS, type AnalysisPart } from '../../../src/shared/analysis'
import { asClientCtx, TestClientCtx } from '../helpers/harness'
import { click, makeKit, mount, query, queryAll, text } from '../helpers/kit'
import { buttonByText, makeView, projectionsFor, richTimeline, T0 } from './contextViewHarness'

const kit = makeKit()
const firstTask = { id: 'task', title: 'Verify the changes', status: 'in_progress', createdSeq: 4, startSeq: 5, elapsedMs: 2000, tokens: 20, steps: 1 }
const cot = {
  cotFidelity: 'plaintext', reasoningTokens: 100, reasoningToAnswerRatio: 2.5, reasoningPerToolCall: null,
  planAlignmentRate: 0.75, withinStepRepeatRate: 0.1, findings: [
    { seq: 1, step: 42, kind: 'plan-drift' }, { seq: 15, step: 0, kind: 'plan-drift' },
  ],
}
const parts: Record<AnalysisPart, unknown> = {
  cot,
  skills: {
    distinctSkills: 1, loads: 2, reloadsAfterCompaction: 1, residencyTokens: 100,
    rows: [{ name: 'review', loadedSeq: 2, utilization: 'active', residencyTokens: 100, roi: 0.001, before: { rate: null }, after: { rate: 1 } }],
    findings: [{ kind: 'reload-after-compaction', name: 'review', loadedSeq: 3 }],
  },
  taskFlow: {
    taskCount: 2, phaseCount: 6, reworkCycles: 2,
    phases: ['explore', 'plan', 'implement', 'verify', 'fix', 'deliver'].map((phase, i) => ({ phase, startSeq: i + 10 })),
    transitions: [{ from: 'verify', to: 'fix', count: 2 }, { from: 'fix', to: 'verify', count: 2 }],
    tasks: [firstTask, { ...firstTask, id: 'other', title: 'Record the findings', createdSeq: 6, startSeq: undefined }],
    findings: [{ kind: 'rework-loop', seq: 7, cycles: 2 }],
  },
  delegation: {
    branchCount: 3, peakConcurrency: 2, serialWaitMs: 2000, overlapRate: 0.5, reviewLoopCount: 2, completedReviewLoopCount: 1,
    branches: [
      { dispatchSeq: 8, label: 'Reviewer', status: 'completed', durationMs: 1000, repeatedExplorationRate: 0, briefToOutputRatio: 0.5 },
      { dispatchSeq: 9, childId: 'research', status: 'failed' },
      { dispatchSeq: 10, status: 'pending' },
    ],
    reviewLoops: [{ fixSeq: 11, recheckSeq: 12, marginalMs: 3000, marginalTokens: 25 }, { fixSeq: 13 }],
    findings: [{ kind: 'failed', dispatchSeq: 9, childId: 'research' }, { kind: 'empty-output', dispatchSeq: 10 }],
  },
}

function stubRoute(read: (part: AnalysisPart, session: string) => unknown = part => parts[part]) {
  const fetch = vi.fn((route: string, init: RequestInit) => {
    if (!route.endsWith('/analysis')) return Promise.resolve(new Response(null, { status: 404 }))
    const request = JSON.parse(String(init.body)) as { sessionId: string; parts: [AnalysisPart] }
    expect(request.parts).toHaveLength(1)
    const part = request.parts[0]
    const data = read(part, request.sessionId)
    const value = data === null ? null : { version: 1, sessionId: request.sessionId, parts: { [part]: data } }
    return Promise.resolve(Response.json({ ok: true, value }))
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

afterEach(() => {
  disposeRetention()
  vi.unstubAllGlobals()
})

test('renders four independent parts, every phase and edge, and every finding and row jump', async () => {
  const fetch = stubRoute()
  const jump = vi.fn()
  const m = await mount(h(AnalysisView, { sessionId: 'analysis', t: kit.t, onJump: jump }))
  expect(fetch).toHaveBeenCalledTimes(4)
  expect(queryAll(m.container, 'h2').map(text)).toEqual(ANALYSIS_PARTS.map(part => kit.t(`analysis.card.${part}`)))
  expect(text(query(m.container, '.lc-analysis-fidelity-plaintext'))).toBe('Plaintext')
  expect(queryAll(m.container, '.lc-analysis-path li').map(text)).toEqual(['Explore', 'Plan', 'Implement', 'Verify', 'Fix', 'Deliver'])
  expect(text(query(m.container, '.lc-analysis-edges'))).toContain('Fix → Verify ×2')
  expect(text(m.container)).toContain('Tool success — → 100.0%')
  expect(text(m.container)).toContain('1 / 2')
  expect(text(m.container)).toContain('Recheck pending')
  expect(text(m.container)).toContain('Rechecked')
  expect(queryAll(m.container, '.lc-analysis-findings .lc-analysis-detail').map(text)).toEqual([
    'Step #42', 'Step #0', 'Step #3 · review', 'Step #7', 'Step #9 · research', 'Step #10',
  ])
  const buttons = queryAll(m.container, '.lc-analysis-action')
  const sequences = [1, 15, 2, 3, 5, 6, 7, 8, 9, 10, 11, 13, 9, 10]
  expect(buttons).toHaveLength(sequences.length)
  for (const [index, button] of buttons.entries()) {
    expect(text(button)).toBe('Jump to step')
    await click(button)
    expect(takeContextFocusRequest('analysis')).toEqual({ mode: 'step', seq: sequences[index], overview: false })
  }
  expect(jump).toHaveBeenCalledTimes(buttons.length)
})

test('an analysis jump exits automatic overview and highlights the target step in a long session', async () => {
  const sessionId = 'long-analysis'
  const targetSeq = 4
  stubRoute(part => part === 'cot' ? { ...cot, findings: [{ seq: targetSeq, kind: 'plan-drift' }] } : parts[part])
  const data = richTimeline()
  const requests = Array.from({ length: 101 }, (_, index) => ({
    ...data.requests[0], seq: index + 1, step: index + 1, time: T0 + index * 1000,
  }))
  const Context = makeView(new TestClientCtx())
  const context = await mount(h(Context, { sessionId, useProjection: projectionsFor(richTimeline({ requests })) }))
  const overview = () => buttonByText(context.container, kit.t('timeline.overview'))
  expect(overview().classList.contains('lc-gran-on')).toBe(true)

  const analysis = await mount(h(AnalysisView, { sessionId, t: kit.t, onJump: vi.fn() }))
  await click(query(analysis.container, '[data-analysis-part=cot] button'))
  expect(overview().classList.contains('lc-gran-on')).toBe(false)
  expect(query(context.container, '.lc-bar-selected').getAttribute('data-seq')).toBe(String(targetSeq))
})

test('shows the reported tool success rate when the other rate is missing or malformed', async () => {
  stubRoute(part => part === 'skills' ? {
    distinctSkills: 2, loads: 2, reloadsAfterCompaction: 0, residencyTokens: 10,
    rows: [
      { name: 'review', loadedSeq: 1, utilization: 'active', after: { rate: 0.75 } },
      { name: 'verify', loadedSeq: 2, utilization: 'active', before: { rate: 0.5 }, after: null },
    ],
    findings: [],
  } : null)
  const m = await mount(h(AnalysisView, { sessionId: 'partial-rates', t: kit.t, onJump: vi.fn() }))
  const rows = queryAll(m.container, '[data-analysis-part=skills] .lc-analysis-row')
  expect(text(rows[0])).toContain('Tool success — → 75.0%')
  expect(text(rows[1])).toContain('Tool success 50.0% → —')
  expect(queryAll(m.container, '[data-analysis-part=skills] .lc-analysis-action')).toHaveLength(2)
})

test('analysis cards declare their own container, bounded lists, and theme-independent padding and action background', () => {
  const css = readFileSync(join(process.cwd(), 'src/client/styles/analysis.css'), 'utf8')
  const card = css.match(/\.lc-root\.lc-analysis \.lc-card\.lc-analysis-card\s*\{([^}]+)\}/)?.[1]
  const action = css.match(/\.lc-analysis-action\s*\{([^}]+)\}/)?.[1]
  const list = css.match(/\.lc-analysis-list\s*\{([^}]+)\}/)?.[1]
  const findings = css.match(/\.lc-analysis-findings\s*\{([^}]+)\}/)?.[1]
  expect(card).toMatch(/padding:\s*14px;/)
  expect(card).toMatch(/container:\s*lc-analysis-card\s*\/\s*inline-size;/)
  expect(action).toMatch(/background:\s*transparent;/)
  expect(list).toMatch(/max-block-size:\s*22rem;/)
  expect(list).toMatch(/overflow-y:\s*auto;/)
  expect(list).toMatch(/scrollbar-gutter:\s*stable;/)
  expect(findings).toMatch(/max-block-size:\s*13rem;/)
})

test('renders empty cards and unavailable reasoning without metrics or findings', async () => {
  const fetch = stubRoute((part, session) => {
    if (part === 'cot') return { ...cot, cotFidelity: session === 'empty' ? 'none' : 'summary', reasoningTokens: 0, findings: [] }
    if (part === 'skills') return { distinctSkills: 0, rows: [], findings: [] }
    if (part === 'taskFlow') return session === 'empty'
      ? { taskCount: 0, phaseCount: 0, tasks: [], phases: [], transitions: [], findings: [] }
      : { taskCount: 0, phaseCount: 1, tasks: [], phases: [], transitions: [], findings: [] }
    return session === 'empty' ? { branchCount: 0, branches: [], reviewLoops: [], findings: [] } : null
  })
  const props = { t: kit.t, onJump: vi.fn() }
  const m = await mount(h(AnalysisView, { ...props, sessionId: 'empty' }))
  expect(text(m.container)).toContain('No skill loads recorded.')
  expect(text(m.container)).toContain('No tasks or phases recorded.')
  expect(text(m.container)).toContain('No delegations recorded.')
  expect(text(query(m.container, '.lc-analysis-fidelity-none'))).toBe('Unavailable')
  expect(queryAll(m.container, 'dd, .lc-analysis-action')).toHaveLength(0)
  await m.update(h(AnalysisView, { ...props, sessionId: 'summary' }))
  expect(fetch).toHaveBeenCalledTimes(8)
  expect(text(query(m.container, '.lc-analysis-fidelity-summary'))).toBe('Summary')
  expect(text(query(m.container, 'dd'))).toBe('—')
  expect(text(m.container)).toContain('No analysis data available.')
})

test('observes cards independently, retains loading placeholders, and retries the failed card', async () => {
  const waiting = new Map<Element, IntersectionObserverCallback>()
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private readonly notify: IntersectionObserverCallback) {}
    observe(el: Element) { waiting.set(el, this.notify) }
    disconnect() {}
  })
  vi.stubGlobal('requestIdleCallback', (callback: () => void) => { callback(); return 1 })
  vi.stubGlobal('cancelIdleCallback', vi.fn())
  const fetch = stubRoute(part => part === 'cot' ? { ...cot, findings: [{ kind: 'plan-drift' }] } : parts[part])
  fetch.mockRejectedValueOnce(new Error('offline'))
  const m = await mount(h(AnalysisView, { sessionId: 'lazy', t: kit.t, onJump: vi.fn() }))
  expect(fetch).not.toHaveBeenCalled()
  expect(queryAll(m.container, '[aria-busy=true]')).toHaveLength(4)
  const card = query(m.container, '[data-analysis-part=cot]')
  await act(async () => { waiting.get(card)?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver) })
  const alert = query(card, '[role=alert]')
  expect(text(alert)).toContain('Analysis failed to load.')
  await click(query(alert, 'button'))
  expect(text(card)).toContain('Plan drift')
  expect(queryAll(card, 'button')).toHaveLength(0)
  expect(queryAll(card, '.lc-analysis-detail')).toHaveLength(0)
  expect(queryAll(m.container, '[aria-busy=true]')).toHaveLength(3)
  expect(fetch).toHaveBeenCalledTimes(2)
})

test('keys the native seat, waits for its compatibility marker, and opens Context or its sidebar', async () => {
  const fetch = stubRoute()
  const openTab = vi.fn()
  const ctx = new TestClientCtx({ services: { sidebarRight: { openTab } } })
  const Native = makeAnalysisView(asClientCtx(ctx), kit)
  const m = await mount(h(Native, {}))
  expect(text(m.container)).toBe('')
  await m.update(h(Native, { sessionId: '', useProjection: () => undefined }))
  expect(text(m.container)).toBe('')
  await m.update(h(Native, { sessionId: 'old', useProjection: (_key, select) => select?.(undefined) }))
  expect(query(m.container, '[aria-busy=true]')).toBeDefined()
  await m.update(h(Native, { sessionId: 'old', useProjection: (_key, select) => select?.({ unsupported: { current: '0.1.7', minimum: '0.2.0-rc.2' } }) }))
  expect(text(m.container)).toContain('v0.2.0-rc.2')
  expect(fetch).not.toHaveBeenCalled()
  await m.update(h(Native, { sessionId: 'native' }))
  await click(query(m.container, '[data-analysis-part=cot] button'))
  expect(openTab).toHaveBeenCalledTimes(1)
  expect(takeContextFocusRequest('native')).toEqual({ mode: 'step', seq: 1, overview: false })

  const picked = vi.fn()
  const shell = (seat: boolean) => h('div', { 'data-conversation-scroll': '' },
    h('button', { role: 'tab', onClick: picked }, 'Context'), h(Native, {
      sessionId: 'supported', ...(seat ? { useProjection: (key: string, select?: (value: unknown) => unknown) => {
        const [value] = useState({ ok: true })
        expect(key).toBe('contextTimeline')
        return select?.(value)
      } } : {}),
    }),
  )
  await m.update(shell(false))
  await m.update(shell(true))
  expect(query(m.container, '[data-conversation-scroll]').hasAttribute('data-lc-surface')).toBe(true)
  await click(query(m.container, '[data-analysis-part=cot] button'))
  expect(picked).toHaveBeenCalledTimes(1)
  expect(openTab).toHaveBeenCalledTimes(1)
  expect(takeContextFocusRequest('supported')).toEqual({ mode: 'step', seq: 1, overview: false })
})
