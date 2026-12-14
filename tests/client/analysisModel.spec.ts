import { afterEach, expect, test, vi } from 'vitest'
import {
  averageRepeatExploration, branchToneOf, branchWasteScore, buildFleetGantt, buildPulseBars,
  enrichLoopFindings, filterFleetBranches, healthSummaryOf, loadSavedRules, projectAiSemantics,
  projectPresetSemantics, projectRuleSemantics, saveRules, severityOfKind, stageDistributionOf,
} from '../../src/client/analysisModel'
import { disposeRetention } from '../../src/client/retention'
import {
  clearAnalysisReturn, currentAnalysisReturn, returnToAnalysis, setAnalysisReturn, stepAnalysisReturn,
  takeAnalysisRestore,
} from '../../src/client/viewFocus'
import type { CotAnalysis, DelegationAnalysis, DelegationBranch, SemanticAiResponse, SemanticsAnalysis, TaskFlowAnalysis } from '../../src/shared/analysis'
import { makeKit } from './helpers/kit'

const { t } = makeKit()

const baseSem: SemanticsAnalysis = {
  totalTokens: 300,
  reasoningTokens: 120,
  answerTokens: 60,
  stepCount: 2,
  interactionCount: 2,
  effectiveShare: 0.7,
  reworkWasteShare: 0.3,
  digestBytes: 400,
  compactions: [],
  categories: {
    progress: { tokens: 200, reasoningTokens: 80, steps: 1, share: 0.67 },
    rework: { tokens: 100, reasoningTokens: 40, steps: 1, share: 0.33 },
    explore: { tokens: 0, reasoningTokens: 0, steps: 0, share: 0 },
    waste: { tokens: 0, reasoningTokens: 0, steps: 0, share: 0 },
  },
  interactions: [
    {
      index: 1, seq: 1, startSeq: 1, endSeq: 2, prompt: 'Tune cuda kernel', intent: 'goal', category: 'progress',
      tokens: 200, reasoningTokens: 80, answerTokens: 40, steps: 1, toolCalls: 1, errors: 0,
      tools: ['edit'], paths: ['/kernel.cu'], share: 0.67,
    },
    {
      index: 2, seq: 3, startSeq: 3, endSeq: 4, prompt: 'Other task', intent: 'deliver', category: 'rework',
      tokens: 100, reasoningTokens: 40, answerTokens: 20, steps: 1, toolCalls: 1, errors: 1,
      tools: ['bash'], paths: ['/notes.md'], share: 0.33,
    },
  ],
  steps: [
    {
      seq: 2, interactionIndex: 1, category: 'progress', tokens: 200, reasoningTokens: 80, answerTokens: 40,
      toolCalls: 1, errors: 0, tools: ['edit'], paths: ['/kernel.cu'],
    },
    {
      seq: 4, step: 2, interactionIndex: 99, category: 'rework', tokens: 100, reasoningTokens: 40, answerTokens: 20,
      toolCalls: 1, errors: 1, tools: ['bash'], paths: ['/notes.md'], snippet: 'check', errorSnippet: 'boom',
    },
  ],
}

afterEach(() => {
  disposeRetention()
  localStorage.clear()
  vi.restoreAllMocks()
})

test('loadSavedRules and saveRules sanitize, bound, and degrade gracefully on storage failures', () => {
  expect(loadSavedRules()).toEqual([])
  localStorage.setItem('dsh-context.semanticRules.v1', '{"not":"array"}')
  expect(loadSavedRules()).toEqual([])
  localStorage.setItem('dsh-context.semanticRules.v1', 'not-json')
  expect(loadSavedRules()).toEqual([])
  localStorage.setItem('dsh-context.semanticRules.v1', JSON.stringify([
    null,
    { id: 1, label: 'x', match: 'y' },
    { id: 'empty', label: '   ', match: 'y' },
    { id: 'r1', label: 'CUDA', match: 'kernel', color: '' },
    ...Array.from({ length: 10 }, (_, i) => ({ id: `k${i}`, label: `L${i}`, match: `m${i}`, color: '#111' })),
  ]))
  const loaded = loadSavedRules()
  expect(loaded).toHaveLength(8)
  expect(loaded[0].color).not.toBe('')

  saveRules(loaded)
  expect(loadSavedRules()).toHaveLength(8)

  const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
  expect(() => { saveRules(loaded) }).not.toThrow()
  spy.mockRestore()
})

test('projectRuleSemantics and projectAiSemantics cover full, truncated, zero-token, and fallback paths', () => {
  expect(projectRuleSemantics(baseSem, [{ id: 'bad', label: '', match: 'a', color: '' }], t).categories).toHaveLength(4)

  const ruled = projectRuleSemantics(baseSem, [{ id: 'cuda', label: 'CUDA', match: 'kernel', color: '' }], t)
  expect(ruled.categories.map(c => c.id)).toEqual(['cuda', 'other'])
  expect(ruled.categories[0].tokens).toBe(200)
  expect(ruled.categories[1].tokens).toBe(100)

  const truncatedSem: SemanticsAnalysis = { ...baseSem, stepCount: 500, totalTokens: 0, interactions: baseSem.interactions.map(i => ({ ...i, tokens: 0 })) }
  const ruledTrunc = projectRuleSemantics(truncatedSem, [{ id: 'cuda', label: 'CUDA', match: 'kernel', color: '#0d9488' }], t)
  expect(ruledTrunc.categories[0].share).toBe(0.5)

  const emptyRuleSem: SemanticsAnalysis = { ...baseSem, stepCount: 0, totalTokens: 0, steps: [], interactions: [] }
  expect(projectRuleSemantics(emptyRuleSem, [{ id: 'cuda', label: 'CUDA', match: 'kernel', color: '#0d9488' }], t).categories[0].share).toBe(0)

  const badAi: SemanticAiResponse = { status: 'no-model', sessionId: 's', prompt: 'p', cached: false, digestBytes: 1, categories: [], interactions: [], steps: [] }
  expect(projectAiSemantics(baseSem, badAi, t)).toEqual(projectPresetSemantics(baseSem, t))

  const okAi: SemanticAiResponse = {
    status: 'ok', sessionId: 's', prompt: 'p', cached: false, digestBytes: 1,
    categories: [{ id: 'a', label: 'A', color: '#111', tokens: 300, reasoningTokens: 120, steps: 2, share: 1 }],
    interactions: [{ index: 1, categoryId: 'a' }],
    steps: [{ seq: 4, categoryId: 'a', reason: 'matched' }],
  }
  const projected = projectAiSemantics(baseSem, okAi, t)
  expect(projected.steps[0].categoryId).toBe('a')
  expect(projected.steps[1].reason).toBe('matched')

  const fallbackStepAi: SemanticAiResponse = {
    status: 'ok', sessionId: 's', prompt: 'p', cached: false, digestBytes: 1,
    categories: [{ id: 'a', label: 'A', color: '#111', tokens: 300, reasoningTokens: 120, steps: 2, share: 1 }],
    interactions: [{ index: 1, categoryId: 'missing' }],
    steps: [{ seq: 2, categoryId: 'missing' }],
  }
  expect(projectAiSemantics(baseSem, fallbackStepAi, t).steps[1].categoryId).toBe('a')
})

test('enrichLoopFindings, severityOfKind, and healthSummaryOf cover all tones and edge cases', () => {
  expect(severityOfKind('tool-error-loop')).toBe('high')
  expect(severityOfKind('backtracking')).toBe('rework')
  expect(severityOfKind('overthinking')).toBe('low')

  const cot: CotAnalysis = {
    cotFidelity: 'plaintext', reasoningTokens: 0, answerTokens: 0, toolCalls: 0,
    reasoningToAnswerRatio: null, reasoningPerToolCall: null, withinStepRepeatRate: null, adjacentStepRepeatRate: null,
    backtrackSignals: 0, toolErrorLoops: 0, planAlignmentRate: 0.5, errorRecoveryRate: null, compactionForgettingRate: null,
    findings: [{ seq: 0, kind: 'overthinking' }, { seq: 5, kind: 'repetition' }],
    steps: [
      { seq: 5, reasoningTokens: 10, answerTokens: 5, toolCalls: 0, withinStepRepeatRate: null, adjacentStepRepeatRate: 0.2, backtrackSignals: 0, planReferences: 0, matchedPlanReferences: 0 },
    ],
  }
  const tf: TaskFlowAnalysis = {
    tasks: [], phases: [{ phase: 'explore', startSeq: 1, endSeq: 2, elapsedMs: 0, tokens: 0, steps: 2 }],
    transitions: [], findings: [{ kind: 'context-growth', seq: 3, phase: 'explore', startSeq: 1, tokens: 100 }],
    taskCount: 0, phaseCount: 1, reworkCycles: 0, unverifiedChanges: 0, contextSamples: 0,
  }
  const enriched = enrichLoopFindings(cot, tf, baseSem)
  expect(enriched.some(e => e.repeatRate === 0.2)).toBe(true)
  expect(enrichLoopFindings(cot, undefined, undefined)).toHaveLength(2)
  expect(enrichLoopFindings(undefined, tf, undefined)).toHaveLength(1)
  expect(enrichLoopFindings({ ...cot, steps: undefined as unknown as CotAnalysis['steps'] }, undefined, undefined)).toHaveLength(2)
  expect(stageDistributionOf(tf, 'tokens')).toEqual([{ phase: 'explore', value: 2, share: 1, color: '#3b82f6' }])
  expect(stageDistributionOf({
    ...tf,
    phases: [
      { phase: 'explore', startSeq: 1, endSeq: 2, elapsedMs: 0, tokens: 0, steps: 0 },
      { phase: 'explore', startSeq: 3, endSeq: 4, elapsedMs: 0, tokens: 0, steps: 2 },
    ],
  }, 'tokens')).toHaveLength(1)
  expect(stageDistributionOf({ ...tf, phases: [] }, 'time')).toEqual([])

  expect(healthSummaryOf(undefined, undefined, undefined, undefined)).toMatchObject({
    effectiveTone: 'ok', loopTone: 'ok', fleetTone: 'ok', driftTone: 'ok',
  })
  expect(healthSummaryOf({ ...baseSem, effectiveShare: 0.5 }, cot, {
    branches: [{ source: 'codex', dispatchSeq: 1, dispatchedAt: 1, status: 'completed', repeatedExplorationRate: 0.3 }],
    branchCount: 1, peakConcurrency: 1, concurrency: [], serialWaitMs: 0, overlapRate: 0,
    reviewLoops: [], reviewLoopCount: 0, completedReviewLoopCount: 0, findings: [], findingCount: 0,
  }, tf)).toMatchObject({ effectiveTone: 'warn', loopTone: 'warn', fleetTone: 'warn', driftTone: 'bad' })
  expect(healthSummaryOf({ ...baseSem, effectiveShare: 0.2 }, undefined, undefined, undefined).effectiveTone).toBe('bad')
  expect(averageRepeatExploration([])).toBeNull()
})

test('buildFleetGantt, branchToneOf, branchWasteScore, and filterFleetBranches cover >6 lanes, gaps, filters, and all sorts', () => {
  const emptyDel: DelegationAnalysis = {
    branches: [{ source: 'dsh', dispatchSeq: 1, dispatchedAt: 0, status: 'pending' }],
    branchCount: 1, peakConcurrency: 0, concurrency: [], serialWaitMs: 0, overlapRate: 0,
    reviewLoops: [], reviewLoopCount: 0, completedReviewLoopCount: 0, findings: [], findingCount: 0,
  }
  expect(buildFleetGantt(emptyDel).lanes).toBe(0)

  const branches: DelegationBranch[] = [
    ...Array.from({ length: 8 }, (_, i) => ({
      source: 'codex' as const, dispatchSeq: i + 1, dispatchedAt: i === 7 ? 1000 : 1000 + i * 20,
      ...(i === 0 ? { durationMs: 1200 } : i === 1 ? { finishedAt: 2400 } : { finishedAt: 2200 - i * 40 }),
      status: i === 2 ? 'completed' as const : i === 3 ? 'failed' as const : 'completed' as const,
      ...(i === 2 ? { outputTokens: 0 } : { briefToOutputRatio: i === 4 ? 25 : 2 }),
      ...(i === 1 ? {} : { childTokens: i * 1000, durationMs: i * 500 }),
      ...(i === 5 ? { repeatedExplorationRate: 0.4, label: 'MatchMe' } : i === 0 ? { repeatedExplorationRate: 0.1 } : {}),
      childId: `c-${i}`,
    })),
    { source: 'dsh', dispatchSeq: 97, dispatchedAt: 4000, status: 'completed' },
    { source: 'dsh', dispatchSeq: 98, dispatchedAt: 5000, finishedAt: 5200, status: 'completed' },
    { source: 'dsh', dispatchSeq: 99, dispatchedAt: 5050, finishedAt: 5100, status: 'completed' },
  ]
  const gantt = buildFleetGantt({ ...emptyDel, branches, branchCount: branches.length })
  expect(gantt.lanes).toBe(6)
  expect(gantt.gaps.length).toBeGreaterThan(0)
  expect(branchToneOf(branches[2])).toBe('bad')
  expect(branchToneOf(branches[4])).toBe('warn')
  expect(branchWasteScore(branches[2])).toBeGreaterThan(1)
  expect(branchWasteScore(branches[8])).toBe(0)

  const pendingOnly = buildFleetGantt({
    ...emptyDel,
    branches: [
      { source: 'paseo', dispatchSeq: 1, dispatchedAt: 1000, status: 'pending' },
      { source: 'paseo', dispatchSeq: 2, dispatchedAt: 5000, status: 'pending' },
    ],
    branchCount: 2,
  })
  expect(pendingOnly.lanes).toBe(1)
  expect(pendingOnly.gaps).toEqual([])

  const mixedPending = buildFleetGantt({
    ...emptyDel,
    branches: [
      { source: 'codex', dispatchSeq: 1, dispatchedAt: 1000, finishedAt: 1200, status: 'completed' },
      { source: 'paseo', dispatchSeq: 2, dispatchedAt: 2000, status: 'pending' },
      { source: 'paseo', dispatchSeq: 3, dispatchedAt: 5000, status: 'pending' },
    ],
    branchCount: 3,
  })
  expect(mixedPending.gaps).toEqual([])

  expect(filterFleetBranches(branches, 'repeat', '', 'repeat')).toHaveLength(1)
  expect(filterFleetBranches(branches, 'all', '', 'repeat')).toHaveLength(branches.length)
  expect(filterFleetBranches(branches, 'waste', '', 'tokens').length).toBeGreaterThan(0)
  expect(filterFleetBranches(branches, 'all', '', 'tokens')).toHaveLength(branches.length)
  expect(filterFleetBranches(branches, 'all', '', 'duration')).toHaveLength(branches.length)
  expect(filterFleetBranches(branches, 'all', 'matchme', 'duration')).toHaveLength(1)
  expect(filterFleetBranches(branches, 'all', 'nonexistent', 'waste')).toHaveLength(0)
})

test('buildPulseBars handles empty, direct, token-fallback, and downsampled bucketed series with peak and compaction preservation', () => {
  expect(buildPulseBars([], [])).toEqual([])

  const projected = projectPresetSemantics(baseSem, t)
  const direct = buildPulseBars(projected.steps, [3, 999], 4)
  expect(direct).toHaveLength(2)
  expect(direct[0]).toMatchObject({ seq: 2, compact: false, metric: 80 })
  expect(direct[1]).toMatchObject({ seq: 4, step: 2, compact: true, metric: 40 })

  const noReasoning = projected.steps.map(s => ({ ...s, reasoningTokens: 0 }))
  expect(buildPulseBars(noReasoning, [], 4).map(b => b.metric)).toEqual([200, 100])

  const manySteps = Array.from({ length: 10 }, (_, i) => ({
    ...projected.steps[0],
    seq: i + 1,
    ...(i === 1 ? { step: 2 } : {}),
    interactionIndex: i < 5 ? 1 : 2,
    reasoningTokens: i === 1 ? 500 : i === 6 ? 900 : 100,
    errors: i === 3 ? 2 : 0,
  }))
  const bucketed = buildPulseBars(manySteps, [4], 4)
  expect(bucketed).toHaveLength(4)
  expect(bucketed[0]).toMatchObject({ seq: 2, step: 2, metric: 500, reasoningTokens: 500, errors: 0 })
  expect(bucketed[1]).toMatchObject({ seq: 4, reasoningTokens: 100, errors: 2, compact: true })
  expect(bucketed[2]).toMatchObject({ seq: 7, metric: 900, reasoningTokens: 900 })

  const hundred = Array.from({ length: 100 }, (_, i) => ({
    ...projected.steps[0],
    seq: i + 1,
    reasoningTokens: i === 99 ? 9999 : 10,
    errors: 0,
  }))
  expect(buildPulseBars(hundred, [], 29).at(-1)?.seq).toBe(100)
})

test('viewFocus analysis return helpers handle missing/boundary entries cleanly', () => {
  clearAnalysisReturn('missing')
  expect(stepAnalysisReturn('missing', 1)).toBeNull()
  expect(takeAnalysisRestore('missing')).toBeNull()

  const onReturn = vi.fn()
  returnToAnalysis('missing', onReturn)
  expect(onReturn).toHaveBeenCalledOnce()

  setAnalysisReturn({
    sessionId: 's1', subView: 'overview', severity: 'all', interactionIndex: null,
    selectedFindingKey: 'k1', scrollTop: 120,
    items: [{ seq: 10, title: 'T', findingKey: 'k1' }],
    index: 0,
  })
  expect(stepAnalysisReturn('s1', -1)).toBeNull()
  expect(stepAnalysisReturn('s1', 1)).toBeNull()
  expect(currentAnalysisReturn('s1')?.scrollTop).toBe(120)
  clearAnalysisReturn('s1')
  expect(currentAnalysisReturn('s1')).toBeNull()
})
