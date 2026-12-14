import assert from 'node:assert/strict'
import { afterEach, expect, test, vi } from 'vitest'
import { ANALYSIS_SEMANTIC_ROUTE as CLIENT_SEMANTIC_ROUTE } from '../../src/client/apiRoutes'
import {
  ANALYSIS_SEMANTIC_ROUTE, buildSemanticAiResult, extractJsonObject, watchSemanticAiChannel,
  type SemanticAiResponse,
} from '../../src/host/analysis/semanticAi'
import { analyzeSemantics, buildSemanticDigest } from '../../src/host/analysis/semantics'
import { makeColdReadGate } from '../../src/host/coldRead'
import { connectionOf, fakeCtx, OPEN_GATE, postJson, type FakeCtx } from './helpers/ctx'

const cleanup: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  vi.restoreAllMocks()
})

function track(fake: FakeCtx): FakeCtx {
  cleanup.push(fake.dispose)
  return fake
}

function userMsg(seq: number, text: string, source?: Record<string, unknown>) {
  return { seq, time: seq * 1000, type: 'user/message', data: { message: { ...(source ? { source } : {}), content: [{ type: 'text', text }] } } }
}

function assistantMsg(seq: number, opts: {
  step?: number
  reasoning?: string
  text?: string
  usage?: Record<string, number>
} = {}) {
  const content: unknown[] = []
  if (opts.reasoning !== undefined) content.push({ type: 'reasoning', text: opts.reasoning })
  if (opts.text !== undefined) content.push({ type: 'text', text: opts.text })
  return {
    seq,
    time: seq * 1000,
    type: 'assistant/message',
    data: {
      ...(opts.step === undefined ? {} : { step: opts.step }),
      message: { content },
      ...(opts.usage ? { usage: opts.usage } : {}),
    },
  }
}

function toolCall(seq: number, callId: string, name: string, args: Record<string, unknown> | string) {
  return {
    seq,
    time: seq * 1000,
    type: 'tool/call',
    data: { callId, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
  }
}

function toolResult(seq: number, callId: string, text: string, isError = false) {
  return {
    seq,
    time: seq * 1000,
    type: 'tool/result',
    data: { message: { isError, source: { callId }, content: [{ type: 'text', text }] } },
  }
}

test('analyzeSemantics segments human turns, skips injections, classifies intents/categories, and detects repeated tool waste', () => {
  const events = [
    null,
    { seq: 'bad', type: 'user/message', data: {} },
    userMsg(1, '<paseo-system kind="agent-notification">ignore</paseo-system>'),
    userMsg(2, 'subagent done', { kind: 'subagent-settled' }),
    userMsg(2, 'skill load', { kind: 'skill-invocation' }),
    userMsg(2, 'injected form', { form: 'reminder' }),
    { seq: 3, time: 3000, type: 'user/message', data: { content: '<USER_REQUEST>Optimize kernel ops</USER_REQUEST>' } },
    assistantMsg(4, { step: 1, reasoning: 'Read kernel file first', usage: { inputTokens: 100, cacheReadTokens: 200, cacheWriteTokens: 50, outputTokens: 50, reasoningTokens: 30 } }),
    toolCall(5, 'c1', 'view_file', { AbsolutePath: '/repo/kernel.cu' }),
    toolResult(6, 'c1', 'ok'),
    { seq: 7, type: 'step/end', data: {} },
    assistantMsg(8, { step: 2, text: 'Updated kernel', usage: { totalTokens: 200, reasoningTokens: 40, outputTokens: 80 } }),
    toolCall(9, 'c2', 'replace_file_content', { TargetFile: '/repo/kernel.cu' }),
    toolResult(10, 'c2', 'ok'),
    { seq: 11, type: 'compaction/summary', data: {} },
    userMsg(12, '报错了，fix shared memory limit error'),
    assistantMsg(13, { step: 3, reasoning: 'Run pytest to reproduce', usage: { totalTokens: 150, reasoningTokens: 60 } }),
    toolCall(14, 'c3', 'bash', { command: 'pytest tests/test_k.py' }),
    toolResult(15, 'c3', 'RuntimeError: shared mem\n[exit code: 1]'),
    assistantMsg(16, { step: 4, reasoning: 'Retry same pytest', usage: { totalTokens: 150, reasoningTokens: 60 } }),
    toolCall(17, 'c4', 'bash', { command: 'pytest tests/test_k.py' }),
    toolResult(18, 'c4', 'RuntimeError: shared mem', true),
    userMsg(19, '验证并跑基准测试'),
    assistantMsg(20, { step: 5, text: 'All bench passed' }),
    toolCall(21, 'c5', 'read', { file_path: '/repo/bench.py' }),
    toolResult(22, 'c5', 'ok'),
    userMsg(23, '整理报告并提交'),
    assistantMsg(24, { step: 6, text: 'Committed' }),
  ]

  const result = analyzeSemantics(events)
  expect(result.interactionCount).toBe(4)
  expect(result.stepCount).toBe(6)
  expect(result.compactions).toEqual([11])
  expect(result.interactions.map(i => i.intent)).toEqual(['goal', 'correction', 'verify', 'deliver'])
  expect(result.interactions[0].prompt).toBe('Optimize kernel ops')
  expect(result.steps.find(s => s.seq === 4)).toMatchObject({ category: 'explore', step: 1, tokens: 400 })
  expect(result.steps.find(s => s.seq === 8)?.category).toBe('progress')
  expect(result.steps.find(s => s.seq === 13)?.category).toBe('rework')
  expect(result.steps.find(s => s.seq === 16)?.category).toBe('waste')
  expect(result.steps.find(s => s.seq === 16)?.errorSnippet).toContain('RuntimeError')
  expect(result.effectiveShare + result.reworkWasteShare).toBeCloseTo(1, 5)
  expect(result.digestBytes).toBeGreaterThan(50)
  expect(buildSemanticDigest(result)).toContain('I1')
  expect(buildSemanticDigest(result)).toContain('S#16')
})

test('analyzeSemantics handles empty logs, long prompts, synthetic initial interaction, and step-count share fallback', () => {
  const empty = analyzeSemantics([])
  expect(empty.stepCount).toBe(0)
  expect(empty.effectiveShare).toBe(0)

  const longText = 'x'.repeat(240)
  const manySteps = [
    { seq: 1, type: 'assistant/message', data: { message: { content: [] } } },
    toolCall(2, 'k1', 'write', { path: '/a.ts' }),
    toolResult(3, 'k1', '', true),
    toolResult(4, 'k2', 'err2', true),
    userMsg(5, longText),
    { seq: 6, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '' }] } } },
    toolCall(7, 'k3', 'bash', { command: 'ls' }),
    toolResult(8, 'k3', 'ok'),
    userMsg(9, 'follow up question'),
    { seq: 10, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'checking' }] } } },
    toolCall(11, 'k4', 'grep', { path: '/src' }),
    toolResult(12, 'k4', 'found'),
    userMsg(13, 'another follow up'),
    { seq: 14, type: 'assistant/message', data: { message: { content: [] } } },
    toolCall(15, 'k5', 'bash', 'raw args'),
    toolResult(16, 'k5', 'bad', true),
  ]
  const res = analyzeSemantics(manySteps)
  expect(res.interactionCount).toBe(4)
  expect(res.interactions[1].prompt.endsWith('…')).toBe(true)
  expect(res.interactions[2].intent).toBe('verify')
  expect(res.interactions[3].intent).toBe('correction')

  const overflow = Array.from({ length: 270 }, (_, i) => assistantMsg(i + 1, { text: `step ${i}` }))
  const trimmed = analyzeSemantics(overflow)
  expect(trimmed.stepCount).toBe(270)
  expect(trimmed.steps).toHaveLength(256)
  expect(buildSemanticDigest(trimmed)).toContain('STEPS:')
})

test('extractJsonObject and buildSemanticAiResult validate and compute deterministic token shares', () => {
  expect(extractJsonObject('no json')).toBeNull()
  expect(extractJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 })
  expect(extractJsonObject('{bad')).toBeNull()

  const sem = analyzeSemantics([
    userMsg(1, 'plan'),
    assistantMsg(2, { text: 'p', usage: { totalTokens: 100, reasoningTokens: 40 } }),
    userMsg(3, 'code'),
    assistantMsg(4, { text: 'c', usage: { totalTokens: 300, reasoningTokens: 100 } }),
  ])
  expect(buildSemanticAiResult('s1', 'p', 100, { provider: 'p', model: 'm' }, sem, { categories: [] })).toBeNull()
  expect(buildSemanticAiResult('s1', 'p', 100, { provider: 'p', model: 'm' }, sem, { categories: [{ id: '', label: '' }] })).toBeNull()

  const built = buildSemanticAiResult('s1', 'split', 120, { provider: 'p', model: 'm' }, sem, {
    categories: [
      { id: 'plan', label: 'Plan', description: 'planning' },
      { id: 'plan', label: 'Dup' },
      { id: 'code', label: 'Code' },
    ],
    interactions: [{ index: 1, categoryId: 'plan', reason: 'planning turn' }, { index: 2, categoryId: 'unknown' }],
    steps: [{ seq: 4, categoryId: 'code', reason: 'coding step' }],
  })
  assert.ok(built)
  expect(built.categories[0]).toMatchObject({ id: 'plan', tokens: 100, share: 0.25 })
  expect(built.categories[1]).toMatchObject({ id: 'code', tokens: 300, share: 0.75 })
})

function mountSemantic(services: Record<string, unknown>, options: Parameters<typeof watchSemanticAiChannel>[1] = {}) {
  const fake = track(fakeCtx({ connection: connectionOf(), ...services }))
  watchSemanticAiChannel(fake.ctx, { coldReads: OPEN_GATE, ...options })
  return fake
}

function postSemantic(fake: FakeCtx, body: unknown) {
  const route = fake.routes.get(ANALYSIS_SEMANTIC_ROUTE)
  assert.ok(route?.fetch)
  return postJson(route, ANALYSIS_SEMANTIC_ROUTE, body)
}

test('semantic AI route validates input, handles missing observer/gate/llm/route, caches results, and handles LLM/parse errors', async () => {
  expect(ANALYSIS_SEMANTIC_ROUTE).toBe(`/${CLIENT_SEMANTIC_ROUTE}`)
  const noObs = mountSemantic({})
  for (const bad of [
    {},
    { sessionId: 's1' },
    { sessionId: 's1', prompt: '   ' },
    { sessionId: 's1', prompt: 'x'.repeat(401) },
    { sessionId: 's1', prompt: 'ok', provider: 'deepseek' },
  ]) {
    expect(await postSemantic(noObs, bad)).toMatchObject({ ok: false, error: { code: 'dsh-context/bad-request' } })
  }
  expect(await postSemantic(noObs, { sessionId: 's1', prompt: 'split' })).toEqual({ ok: true, value: null })

  const sampleEvents = [
    { seq: 0, time: 0, type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-chat' } } } },
    userMsg(1, 'implement feature'),
    assistantMsg(2, { text: 'done', usage: { totalTokens: 100, reasoningTokens: 20 } }),
  ]

  const closed = mountSemantic({ sessionQuery: { observeSession: async () => ({ events: sampleEvents, revision: 'r1' }) } }, {
    coldReads: makeColdReadGate(() => ({ used: 90, limit: 100 })),
  })
  expect(await postSemantic(closed, { sessionId: 's1', prompt: 'split' })).toEqual({ ok: true, value: null })

  const noLlm = mountSemantic({ sessionQuery: { observeSession: async () => ({ events: sampleEvents, revision: 'r1' }) } })
  expect((await postSemantic(noLlm, { sessionId: 's1', prompt: 'split' })).value).toMatchObject({ status: 'no-model' })

  const noModelsLlm = {
    listProviders: () => [{ id: 'p1' }],
    listModels: async () => { throw new Error('offline') },
  }
  const noRoute = mountSemantic({
    sessionQuery: { observeSession: async () => ({ events: sampleEvents, revision: 'r1' }) },
    llm: noModelsLlm,
  })
  expect((await postSemantic(noRoute, { sessionId: 's1', prompt: 'split' })).value).toMatchObject({ status: 'no-model' })

  let streamBehavior: 'ok' | 'bad-json' | 'finish-err' | 'throw' = 'ok'
  const prepareCall = vi.fn(async (cfg: Record<string, unknown>) => ({
    config: cfg,
    stream: async function* () {
      if (streamBehavior === 'throw') throw new Error('boom')
      if (streamBehavior === 'finish-err') {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'rate limited' } } }
        return
      }
      if (streamBehavior === 'bad-json') {
        yield { type: 'text-delta', text: 'not json' }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      yield {
        type: 'text-delta',
        text: JSON.stringify({
          categories: [{ id: 'impl', label: 'Impl' }],
          interactions: [{ index: 1, categoryId: 'impl', reason: 'build' }],
          steps: [{ seq: 2, categoryId: 'impl' }],
        }),
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }))
  const live = mountSemantic({
    sessionQuery: { observeSession: async () => ({ events: sampleEvents, revision: 'r1' }) },
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [{ id: 'deepseek-chat' }],
      prepareCall,
    },
  })

  const first = (await postSemantic(live, { sessionId: 's1', prompt: 'split by phase' })).value as SemanticAiResponse
  expect(first).toMatchObject({ status: 'ok', cached: false, provider: 'deepseek', model: 'deepseek-chat' })
  expect(first.categories[0]).toMatchObject({ id: 'impl', tokens: 100, share: 1 })
  expect(prepareCall).toHaveBeenCalledTimes(1)

  const cached = (await postSemantic(live, { sessionId: 's1', prompt: '  SPLIT BY PHASE ' })).value as SemanticAiResponse
  expect(cached).toMatchObject({ status: 'ok', cached: true })
  expect(prepareCall).toHaveBeenCalledTimes(1)

  const forced = (await postSemantic(live, { sessionId: 's1', prompt: 'split by phase', force: true })).value as SemanticAiResponse
  expect(forced).toMatchObject({ status: 'ok', cached: false })
  expect(prepareCall).toHaveBeenCalledTimes(2)

  streamBehavior = 'bad-json'
  const parsedFail = (await postSemantic(live, { sessionId: 's1', prompt: 'another' })).value as SemanticAiResponse
  expect(parsedFail).toMatchObject({ status: 'parse-failed' })

  streamBehavior = 'finish-err'
  const finishErr = (await postSemantic(live, { sessionId: 's1', prompt: 'another2' })).value as SemanticAiResponse
  expect(finishErr).toMatchObject({ status: 'llm-error', error: 'rate limited' })

  streamBehavior = 'throw'
  const throwErr = (await postSemantic(live, { sessionId: 's1', prompt: 'another3', provider: 'deepseek', model: 'deepseek-chat' })).value as SemanticAiResponse
  expect(throwErr).toMatchObject({ status: 'llm-error', error: 'boom' })
})

test('semantic AI route falls back to direct llm.stream and session logged route / first available provider', async () => {
  const sampleEvents = [
    { seq: 0, time: 0, type: 'request/header', data: { provider: 'openai', model: 'gpt-5' } },
    userMsg(1, 'hello'),
    assistantMsg(2, { text: 'hi' }),
  ]
  const streamOnly = mountSemantic({
    sessionQuery: { observeSession: async () => ({ events: sampleEvents }) },
    llm: {
      listProviders: () => [{ id: 'anthropic' }],
      listModels: async () => [{ id: 'claude-sonnet' }],
      stream: async function* () {
        yield {
          type: 'block-end',
          block: {
            type: 'text',
            text: JSON.stringify({ categories: [{ id: 'chat', label: 'Chat' }], interactions: [{ index: 1, categoryId: 'chat' }] }),
          },
        }
      },
    },
  })
  const res = (await postSemantic(streamOnly, { sessionId: 's1', prompt: 'classify' })).value as SemanticAiResponse
  expect(res).toMatchObject({ status: 'ok', provider: 'anthropic', model: 'claude-sonnet', cached: false })
})

test('covers edge branches in semantics and semanticAi (pending call eviction, digest truncation, route fallbacks, timeout, non-Error throws)', async () => {
  const bigEvents: unknown[] = [
    { seq: 1, type: 'user/message', data: { content: 123 } },
    { seq: 2, type: 'user/message', data: { content: '<USER_REQUEST>   </USER_REQUEST>' } },
    userMsg(3, 'fix first prompt'),
    assistantMsg(4, { text: 'a', usage: { totalTokens: 10 } }),
    toolCall(5, 'u1', 'custom_tool', {}),
    { seq: 6, type: 'tool/call', data: {} },
    toolResult(7, 'missing-no-step', 'ok'),
    { seq: 8, type: 'step/end', data: {} },
    toolResult(9, 'missing-after-end', 'ok'),
    userMsg(10, 'fix second prompt'),
    assistantMsg(11, { text: '' }),
    toolCall(12, 'e1', 'bash', { command: 'false' }),
    toolResult(13, 'e1', 'err1', true),
    toolCall(14, 'e2', 'bash', { command: 'false' }),
    toolResult(15, 'e2', 'err2', true),
    userMsg(16, 'empty turn with no steps'),
    assistantMsg(17, { text: 'pending calls host' }),
  ]
  for (let i = 0; i < 515; i++) {
    bigEvents.push(toolCall(20 + i, `p-${i}`, 'custom_tool', {}))
  }
  bigEvents.push(userMsg(600, 'trailing empty turn'))
  const sem = analyzeSemantics(bigEvents)
  expect(sem.interactions.at(-1)?.category).toBe('progress')
  expect(sem.steps.some(s => s.category === 'waste')).toBe(true)

  const hugeSem = analyzeSemantics(
    Array.from({ length: 130 }, (_, i) => [
      userMsg(i * 4 + 1, `interaction ${i} ${'a'.repeat(140)}`),
      assistantMsg(i * 4 + 2, { reasoning: `reason ${i} ${'b'.repeat(140)}` }),
      toolCall(i * 4 + 3, `c-${i}`, 'bash', { command: `cmd-${i}` }),
      toolResult(i * 4 + 4, `c-${i}`, 'ok'),
    ]).flat(),
  )
  expect(buildSemanticDigest(hugeSem).endsWith('...')).toBe(true)

  const truncatedStepsSem: typeof sem = { ...sem, stepCount: 999 }
  const manyCats = Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, label: `C${i}` }))
  const builtMany = buildSemanticAiResult('s1', 'p', 10, { provider: 'p', model: 'm' }, truncatedStepsSem, {
    categories: manyCats,
    interactions: [{ index: 'bad', categoryId: 'c0' }, { index: 1, categoryId: 'c0' }],
    steps: [{ seq: 'bad', categoryId: 'c0' }, { seq: 4, categoryId: 'c1' }],
  })
  expect(builtMany?.categories).toHaveLength(8)

  const emptyStepBuilt = buildSemanticAiResult('s1', 'p', 10, { provider: 'p', model: 'm' }, analyzeSemantics([]), {
    categories: [{ id: 'c0', label: 'C0' }],
  })
  expect(emptyStepBuilt?.categories[0].share).toBe(0)

  const badBody = mountSemantic({
    sessionQuery: { observeSession: async () => ({ events: 'bad' }) },
  }, { idleSweepMs: 1000 })
  expect(await postSemantic(badBody, '{')).toMatchObject({ ok: false })
  expect(await postSemantic(badBody, { sessionId: 's1', prompt: 'x' })).toEqual({ ok: true, value: null })

  const throwingObs = mountSemantic({
    sessionQuery: { observeSession: async () => { throw 'raw-fail' } },
  })
  expect(await postSemantic(throwingObs, { sessionId: 's1', prompt: 'x' })).toMatchObject({ ok: false, error: { code: 'gateway/internal', message: 'raw-fail' } })

  const loggedOnly = mountSemantic({
    sessionQuery: {
      observeSession: async () => ({
        events: [
          { seq: 0, type: 'request/header', data: { provider: 'p', model: 'm' } },
          userMsg(1, 'go'),
          assistantMsg(2, { text: 'ok' }),
        ],
      }),
    },
    llm: {
      listProviders: () => [{ id: '' }, { id: 'p' }],
      prepareCall: async () => ({}),
    },
  })
  const noStream = (await postSemantic(loggedOnly, { sessionId: 's1', prompt: 'x' })).value as SemanticAiResponse
  expect(noStream).toMatchObject({ status: 'llm-error', error: 'llm stream unavailable' })

  const noMethods = mountSemantic({
    sessionQuery: { observeSession: async () => ({ events: [userMsg(1, 'go'), assistantMsg(2, { text: 'ok' })] }) },
    agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    llm: {},
  })
  const missingStream = (await postSemantic(noMethods, { sessionId: 's1', prompt: 'x' })).value as SemanticAiResponse
  expect(missingStream).toMatchObject({ status: 'llm-error', error: 'llm stream unavailable' })

  const aborting = mountSemantic({
    sessionQuery: { observeSession: async () => ({ events: [userMsg(1, 'go'), assistantMsg(2, { text: 'ok' })] }) },
    llm: {
      listProviders: () => [{ id: 'p' }],
      listModels: async () => [{ id: 'm' }],
      stream: async function* (opts: Record<string, unknown>) {
        const sig = opts.signal as AbortSignal
        yield null
        yield { type: 'block-end', block: { type: 'reasoning', text: 'skip' } }
        await new Promise((resolve) => {
          if (sig.aborted) resolve(null)
          else sig.addEventListener('abort', () => resolve(null), { once: true })
        })
        yield { type: 'finish', reason: { kind: 'aborted' } }
      },
    },
  }, { timeoutMs: 10 })
  const aborted = (await postSemantic(aborting, { sessionId: 's1', prompt: 'x' })).value as SemanticAiResponse
  expect(aborted).toMatchObject({ status: 'llm-error', error: 'llm aborted' })

  const nonErrThrow = mountSemantic({
    sessionQuery: { observeSession: async () => ({ events: [userMsg(1, 'go'), assistantMsg(2, { text: 'ok' })] }) },
    llm: {
      listProviders: () => [{ id: 'p' }],
      listModels: async () => [{ id: 'm' }],
      stream: () => { throw 'string-err' },
    },
  })
  expect((await postSemantic(nonErrThrow, { sessionId: 's1', prompt: 'x' })).value).toMatchObject({ status: 'llm-error', error: 'string-err' })
})

test('closes remaining branch permutations in semantics and semanticAi', async () => {
  expect(extractJsonObject('{bad}')).toBeNull()

  const events: unknown[] = [
    toolCall(0, 'orphan', 'bash', { command: 'ls' }),
    userMsg(1, 'normal'),
    { seq: 2, type: 'user/message', data: { message: { content: [{ type: 'image' }, { type: 'text', text: 'after non-text' }] } } },
    { seq: 3, type: 'assistant/message', data: { message: { content: 'not-array' } } },
    {
      seq: 4, type: 'assistant/message',
      data: {
        message: {
          content: [
            { type: 'tool_use', text: 'ignore-other' },
            { type: 'reasoning', text: 'first r' },
            { type: 'reasoning', text: 'second r' },
            { type: 'text', text: 'first t' },
            { type: 'text', text: 'second t' },
          ],
        },
        usage: { inputTokens: 0, outputTokens: 0 },
      },
    },
    { seq: 5, type: 'tool/call', data: { name: 'custom_tool', arguments: { foo: 1 } } },
    { seq: 6, type: 'tool/result', data: { message: { isError: true, content: [{ type: 'text', text: 'e1' }] } } },
    { seq: 7, type: 'tool/result', data: { message: { isError: true, content: [{ type: 'text', text: 'e2' }] } } },
    assistantMsg(8, { text: 'after err' }),
    toolCall(9, 'w1', 'write', { path: '/x.ts' }),
    toolResult(10, 'w1', 'ok'),
  ]
  for (let i = 0; i < 66; i++) events.push({ seq: 20 + i, type: 'compaction/summary', data: {} })
  for (let i = 0; i < 12; i++) events.push(toolCall(100 + i, `t${i}`, `tool_${i}`, { path: `/p${i}.ts` }))
  const sem = analyzeSemantics(events)
  expect(sem.compactions).toHaveLength(64)

  const zeroStepsOnlyUser = analyzeSemantics([userMsg(1, 'hello')])
  expect(zeroStepsOnlyUser.interactions[0].share).toBe(0)

  const stepMissingOwner: typeof sem = {
    ...sem,
    totalTokens: 0,
    steps: [{ seq: 999, interactionIndex: 999, category: 'progress', tokens: 0, reasoningTokens: 0, answerTokens: 0, toolCalls: 0, errors: 0, tools: [], paths: [] }],
    stepCount: 1,
    interactions: [],
  }
  const builtStepZeroTok = buildSemanticAiResult('s1', 'p', 10, { provider: 'p', model: 'm' }, stepMissingOwner, {
    categories: [{ id: 'a', label: 'A' }],
  })
  expect(builtStepZeroTok?.categories[0].share).toBe(1)
  expect(buildSemanticDigest(stepMissingOwner)).toContain('S#999')

  const noMatchModels = mountSemantic({
    sessionQuery: {
      observeSession: async () => ({
        events: [
          { seq: 0, type: 'request/header', data: { provider: 'logged-p', model: 'logged-m' } },
          userMsg(1, 'go'),
          assistantMsg(2, { text: 'ok' }),
        ],
      }),
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'def-p', model: 'def-m' }) },
    llm: {
      listProviders: () => [{ id: '' }, { id: 'other-p' }, { id: 'def-p' }, { id: 'logged-p' }],
      listModels: async (provider: string) => {
        if (provider === 'def-p') throw new Error('boom')
        if (provider === 'logged-p') return []
        return []
      },
    },
  })
  expect((await postSemantic(noMatchModels, { sessionId: 's1', prompt: 'x' })).value).toMatchObject({ status: 'no-model' })

  const errObs = mountSemantic({
    sessionQuery: { observeSession: async () => { throw new Error('obs-err') } },
  })
  expect(await postSemantic(errObs, { sessionId: 's1', prompt: 'x' })).toMatchObject({ ok: false, error: { code: 'gateway/internal', message: 'obs-err' } })

  const prepFallback = mountSemantic({
    sessionQuery: { observeSession: async () => ({ events: [userMsg(1, 'go'), assistantMsg(2, { text: 'ok' })] }) },
    agentDefaultModel: { currentSelection: () => ({ provider: 'unlisted', model: 'm' }) },
    llm: {
      listProviders: () => [{ id: 'p1' }],
      listModels: async () => [{ id: 'm1' }],
      prepareCall: async () => ({}),
      stream: async function* () {
        yield { type: 'usage' }
        yield { type: 'text-delta', text: JSON.stringify({ categories: [{ id: 'c', label: 'C' }] }) }
        yield { type: 'block-end', block: { type: 'text', text: 'ignored because text non-empty' } }
      },
    },
  })
  expect((await postSemantic(prepFallback, { sessionId: 's1', prompt: 'x' })).value).toMatchObject({ status: 'ok', provider: 'p1', model: 'm1' })

  const parseNull = mountSemantic({
    sessionQuery: { observeSession: async () => ({ events: [userMsg(1, 'go'), assistantMsg(2, { text: 'ok' })] }) },
    llm: {
      listProviders: () => [{ id: 'p1' }],
      listModels: async () => [{ id: 'm1' }],
      stream: async function* () {
        yield { type: 'text-delta', text: '{"categories":[]}' }
      },
    },
  })
  expect((await postSemantic(parseNull, { sessionId: 's1', prompt: 'x' })).value).toMatchObject({ status: 'parse-failed' })
})
