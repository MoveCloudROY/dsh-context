import { describe, expect, test, vi } from 'vitest'
import { createEvidenceReaders, type EvidenceReaderOptions } from '../../src/host/agent/evidenceReaders'
import { createInspectEvidenceTool } from '../../src/host/agent/inspectEvidenceTool'
import { createDiagnoseSessionTool } from '../../src/host/agent/diagnoseSessionTool'
import { createColdTimelineStates } from '../../src/host/coldTimeline'
import { makeColdReadGate } from '../../src/host/coldRead'
import { DEFAULT_BOUNDS } from '../../src/host/config'
import { foldLog } from '../../src/host/detailShadow'
import { ensureTiming } from '../../src/host/foldMetering'
import { createTimelineState } from '../../src/host/foldState'
import { fakeCtx, OPEN_GATE, SKIP_GATE } from './helpers/ctx'
import { assistantMessage, header, stepEnd, stepStart, toolCall, toolResult, userMessage } from './helpers/events'

const childId = 'ext:codex:child'

function catalog(seq: number, child: string) {
  return {
    type: 'subagent/catalog', seq, time: seq, data: { childId: child, childCreatedAt: seq, mode: 'one-shot', label: 'Review' },
  }
}

function sample() {
  const result = toolResult(6, { callId: 'one', content: [{ type: 'text', text: 'failure' }], error: true, time: 60 })
  const message = { ...result.data?.message as object, toolName: 'bash' }
  return [
    userMessage(0, [{ type: 'text', text: 'Start' }], { kind: 'user' }, { time: 0 }),
    stepStart(1, { time: 10 }),
    header(2, { config: { model: 'deepseek-v4-flash', provider: 'deepseek', contextWindow: 1000 }, time: 20 }),
    assistantMessage(3, {
      turn: 1,
      step: 0,
      usage: { inputTokens: 80, cacheReadTokens: 20, outputTokens: 10 },
      content: [{ type: 'reasoning', text: 'r'.repeat(1300) }, { type: 'text', text: 'Run a check' }],
      stream: [{ type: 'chunk', time: 22, chunk: { type: 'reasoning-delta', text: 'r' } }],
      time: 30,
    }),
    toolCall(4, { name: 'bash', callId: 'one', arguments: '{"command":"false"}', time: 40 }),
    null,
    { ...result, data: { message, error: { code: 'EXIT', reason: 'Exited with status 1' } } },
    stepEnd(7, { time: 70 }),
    stepStart(8, { time: 80 }),
    assistantMessage(9, { turn: 1, step: 1, time: 90 }),
    toolCall(10, { name: 'bash', callId: 'two', arguments: '{"command":"true"}', time: 100 }),
    stepEnd(11, { time: 110 }),
    catalog(12, childId),
    catalog(13, 'missing-child'),
    userMessage(14, [{ type: 'text', text: 'Review ended. Its closing message: Could not finish.' }], {
      kind: 'subagent-settled', senderSessionId: childId, summary: 'Review ended.',
    } as never),
  ]
}

function harness(events: readonly unknown[] = sample()) {
  const sessions = { get: vi.fn<(id: string) => unknown>() }
  const ctx = fakeCtx({ sessions }).ctx
  const dispose = vi.fn<(id: string) => void>()
  const active = { observe: true, inherited: 0, failChild: false, abort: () => {} }
  const observations = new Map<string, unknown>([
    ['target', events],
    [childId, [
      { type: 'subagent/descriptor', seq: 0, time: 0, data: { mode: 'one-shot', label: 'Review' } },
      userMessage(1, [{ type: 'text', text: 'Inspect this' }], { kind: 'user' }),
      assistantMessage(2, { content: [{ type: 'text', text: 'Found the cause' }] }),
      toolResult(3, { callId: 'failed', content: [], error: true }),
    ]],
  ])
  const read = vi.fn((id: string, _options: unknown): Promise<unknown> => {
    active.abort()
    if (id === childId && active.failChild) return Promise.reject(new Error('child unavailable'))
    return Promise.resolve({
      source: id === 'target' ? 'live' : 'cold',
      ...(id === childId ? { revision: 'child-rev', inheritedEventCount: active.inherited, header: { id: childId } } : {}),
      events: observations.get(id),
      [Symbol.dispose]: () => { dispose(id) },
    })
  })
  const topology = { remoteMembers: [] } as unknown as Awaited<ReturnType<EvidenceReaderOptions['prepare']>>
  const stateOf = vi.fn<EvidenceReaderOptions['coldStates']['stateOf']>().mockResolvedValue(null)
  const shadow = vi.fn<EvidenceReaderOptions['shadow']['stateOf']>().mockResolvedValue(null)
  const headers = vi.fn(() => ({ headers: [] }))
  const opts: EvidenceReaderOptions = {
    ctx,
    coldReads: OPEN_GATE,
    observe: vi.fn(() => active.observe ? read : undefined),
    prepare: vi.fn(() => Promise.resolve(topology)),
    gate: { stateOf: headers },
    coldStates: { touch() {}, stateOf },
    shadow: { stateOf: shadow },
    resolve: name => name,
    pricing: { usd: vi.fn<EvidenceReaderOptions['pricing']['usd']>().mockReturnValue(null) },
  }
  return { opts, sessions, read, headers, stateOf, shadow, observations, dispose, active, topology }
}

describe('agent evidence readers', () => {
  test('reuses the live shadow for complete facts and a projection-backed delta', async () => {
    const h = harness()
    const state = (await foldLog(sample(), DEFAULT_BOUNDS)).state
    state.contextWindow = 1000
    ensureTiming(state).idleMs = 7
    h.sessions.get.mockReturnValue({ header: { title: 'Build', cwd: '/project' } })
    h.shadow.mockResolvedValue(state)
    vi.mocked(h.opts.pricing.usd).mockReturnValue(0.2)
    const { diagnose, inspect } = createEvidenceReaders(h.opts)
    expect(await diagnose.factsOf?.('target')).toMatchObject({
      title: 'Build',
      cwd: '/project',
      model: 'deepseek-v4-flash',
      provider: 'deepseek',
      steps: 2,
      turns: 1,
      totalTokens: 110,
      inputTokens: 100,
      outputTokens: 10,
      cacheReadTokens: 20,
      costUsd: 0.2,
      peakOccupancy: 36,
      activeMs: 83,
      waitMs: 12,
      decodeMs: 8,
      topTools: [{ name: 'bash', tokens: expect.any(Number) as unknown }],
      topSpikes: expect.arrayContaining([expect.objectContaining({ seq: 3, step: 0 })]) as unknown,
    })
    const delta = await inspect.deltaOf('target', 9, 0)
    expect(delta).toMatchObject({ addedCount: expect.any(Number) as unknown, addedTokens: expect.any(Number) as unknown })
    const nodes = delta?.addedNodes as { tokens: number }[]
    expect(nodes.map(node => node.tokens)).toEqual(nodes.map(node => node.tokens).sort((a, b) => b - a))
    expect(h.headers).toHaveBeenCalledWith({ header: { title: 'Build', cwd: '/project' } }, 'contextHeaders')
    expect(h.stateOf).not.toHaveBeenCalled()
    expect(h.read).not.toHaveBeenCalled()
    expect(await inspect.commandsOf('target', { limit: 2 })).toMatchObject({ total: 2 })
    expect(h.stateOf).not.toHaveBeenCalled()
    state.commandsFloor = 4
    h.stateOf.mockResolvedValue({ state, headers: [], header: undefined })
    expect(await inspect.commandsOf('target', { limit: 2 })).toMatchObject({ total: 2 })
    expect(h.stateOf).toHaveBeenCalledWith('target', { fullHistory: true, trustedOnly: true })
  })

  test('folds complete cold history through the existing gate and bypasses native sessions for external IDs', async () => {
    const h = harness()
    const events = sample().filter(event => event !== null)
    const read = vi.fn(() => Promise.resolve({
      source: 'cold',
      revision: 'r1',
      header: { cwd: '/mirror' },
      events,
      [Symbol.dispose]: () => { h.dispose(childId) },
    }))
    const gate = makeColdReadGate(() => ({ used: 0, limit: 100 }))
    const coldStates = createColdTimelineStates(h.opts.ctx, { ...DEFAULT_BOUNDS, maxRequestSteps: 1, maxEvents: 1, maxCommands: 1 }, {
      coldReads: gate,
      observe: () => read,
    })
    const { diagnose, inspect } = createEvidenceReaders({ ...h.opts, coldReads: gate, coldStates })
    const signal = new AbortController().signal
    expect(await diagnose.factsOf?.(childId, signal)).toMatchObject({ cwd: '/mirror', steps: 2, totalTokens: 110 })
    expect(await inspect.deltaOf(childId, 9, null)).toMatchObject({ addedCount: expect.any(Number) as unknown })
    const first = await inspect.commandsOf(childId, { limit: 1 })
    expect(first).toMatchObject({ items: [{ seq: 10, status: 'running' }], total: 2, nextCursor: 10 })
    const second = await inspect.commandsOf(childId, { beforeSeq: 10, limit: 1 })
    expect(second).toMatchObject({ items: [{ seq: 4, durationMs: 20, status: 'failed' }], total: 2 })
    expect(second).not.toHaveProperty('nextCursor')
    expect(h.sessions.get).not.toHaveBeenCalled()
    expect(h.headers).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledWith(childId, { projectionMode: 'none', signal })
    expect(h.dispose).toHaveBeenCalledTimes(4)
  })

  test('ranks bounded spikes and tools and leaves unrecorded optional metrics absent', async () => {
    const h = harness()
    const state = createTimelineState()
    state.requests = Array.from({ length: 12 }, (_, index) => ({ seq: index, time: index, total: (index + 1) ** 2 }))
    state.toolTally = { a: 3, b: 3, c: 1, d: 1 }
    state.archived = [{ seq: 0, cat: 'tool', tokens: 20, tool: 'b' }]
    h.stateOf.mockResolvedValue({ state, headers: [], header: undefined })
    const { diagnose } = createEvidenceReaders(h.opts)
    const facts = await diagnose.factsOf?.('target')
    expect(facts?.topSpikes?.map(item => item.seq)).toEqual([11, 10, 9, 8, 7, 6, 5, 4])
    expect(facts?.topTools).toEqual([
      { name: 'b', calls: 3, tokens: 20 }, { name: 'a', calls: 3 }, { name: 'c', calls: 1 }, { name: 'd', calls: 1 },
    ])
    expect(facts).not.toHaveProperty('costUsd')
    expect(facts).not.toHaveProperty('peakOccupancy')
    expect(facts).not.toHaveProperty('activeMs')
  })

  test('paginates timeline milestones and retrieves request usage, timing and matching tool results', async () => {
    const h = harness()
    const state = (await foldLog(sample(), DEFAULT_BOUNDS)).state
    state.events = [
      { seq: 2, time: 20, kind: 'model' },
      { seq: 6, time: 60, kind: 'inject' },
      { seq: 12, time: 120, kind: 'agent' },
    ]
    h.stateOf.mockResolvedValue({ state, headers: [], header: undefined })
    const { inspect } = createEvidenceReaders(h.opts)
    const signal = new AbortController().signal
    const step = await inspect.stepOf('target', 6, signal)
    expect(step).toMatchObject({
      request: { seq: 3, activeMs: 60 },
      usage: { inputTokens: 80, cacheReadTokens: 20, outputTokens: 10 },
      start: 10,
      end: 70,
      reasoning: 'r'.repeat(1200),
      text: 'Run a check',
      toolCalls: [{ seq: 4, callId: 'one', name: 'bash', arguments: '{"command":"false"}' }],
      toolResults: [{ seq: 6, callId: 'one', isError: true, text: 'failure', error: { code: 'EXIT', reason: 'Exited with status 1' } }],
    })
    expect((step?.timing as unknown[]).length).toBeGreaterThan(0)
    expect(h.opts.observe).toHaveBeenCalledWith(h.opts.ctx, h.topology)
    expect(h.read).toHaveBeenCalledWith('target', { projectionMode: 'none', signal })
    expect(h.dispose).toHaveBeenCalledWith('target')
    expect(await inspect.eventsOf('target', { fromSeq: 2, toSeq: 6, limit: 1 })).toMatchObject({
      items: [{ seq: 2, kind: 'model' }], total: 2, nextCursor: 1,
    })
    expect(await inspect.eventsOf('target', { fromSeq: 2, toSeq: 6, cursor: 1, limit: 1 })).toMatchObject({
      items: [{ seq: 6, kind: 'inject' }], total: 2,
    })
    expect(await inspect.eventsOf('target', { limit: 8 })).not.toHaveProperty('nextCursor')
    expect(await inspect.stepOf('target', 400)).toBeNull()
  })

  test('pages every milestone when multiple rows share the same sequence', async () => {
    const h = harness()
    const state = createTimelineState()
    state.events = [
      { seq: 6, time: 60, kind: 'inject' },
      { seq: 7, time: 70, kind: 'todo-add', ord: 0 },
      { seq: 7, time: 70, kind: 'todo-done', ord: 1 },
      { seq: 7, time: 70, kind: 'team-task-complete', ord: 2 },
      { seq: 8, time: 80, kind: 'agent' },
    ]
    h.stateOf.mockResolvedValue({ state, headers: [], header: undefined })
    const { inspect } = createEvidenceReaders(h.opts)
    const scope = { fromSeq: 7, toSeq: 7, limit: 1 }
    const first = await inspect.eventsOf('target', scope)
    expect(first).toEqual({ items: [state.events[1]], total: 3, nextCursor: 1 })
    const second = await inspect.eventsOf('target', { ...scope, cursor: first?.nextCursor })
    expect(second).toEqual({ items: [state.events[2]], total: 3, nextCursor: 2 })
    const last = await inspect.eventsOf('target', { ...scope, cursor: second?.nextCursor })
    expect(last).toEqual({ items: [state.events[3]], total: 3 })
  })

  test('uses request boundaries on externally recorded logs with no step markers', async () => {
    const events = [
      assistantMessage(0, {}),
      toolResult(1, { callId: 'first', content: [{ type: 'text', text: 'output' }] }),
      assistantMessage(2, { content: [] }),
    ]
    const state = (await foldLog(events, DEFAULT_BOUNDS)).state
    const h = harness(events)
    h.stateOf.mockResolvedValue({ state, headers: [], header: undefined })
    const { inspect } = createEvidenceReaders(h.opts)
    expect(await inspect.stepOf('target', 1)).toMatchObject({
      request: { seq: 0 },
      text: 'reply',
      timing: [],
      toolResults: [{ callId: 'first', isError: false }],
    })
    expect(await inspect.stepOf('target', 2)).not.toHaveProperty('reasoning')
  })

  test('limits evidence to the selected step and tolerates malformed preview blocks', async () => {
    const events = [
      stepStart(0),
      assistantMessage(1, {}),
      stepEnd(2),
      toolResult(3, { callId: 'out-of-step', content: [] }),
      stepStart(4),
      assistantMessage(5, {
        content: [{ type: 'reasoning', text: '' }, { type: 'text' } as never],
        usage: { outputTokens: 1, inputTokens: undefined },
      }),
      {
        seq: 6, type: 'tool/result', time: 0, data: { message: { toolCallId: 'unscoped', isError: true } },
      },
      stepEnd(7),
    ]
    const h = harness(events)
    const state = (await foldLog(events, DEFAULT_BOUNDS)).state
    h.sessions.get.mockReturnValue({})
    delete state.toolTally
    h.shadow.mockResolvedValue(state)
    const { diagnose, inspect } = createEvidenceReaders(h.opts)
    expect(await diagnose.factsOf?.('target')).toMatchObject({ topTools: [] })
    expect(await inspect.stepOf('target', 3)).toBeNull()
    const step = await inspect.stepOf('target', 6)
    expect(step).toMatchObject({ usage: { outputTokens: 1 }, toolResults: [{ callId: 'unscoped', isError: true }] })
    expect(step).not.toHaveProperty('text')
    expect(step?.usage).not.toHaveProperty('inputTokens')
  })

  test('does not cache a partial full-history fold after cancellation', async () => {
    const h = harness()
    const controller = new AbortController()
    const observer = vi.fn((_sessionId: string, options: unknown): Promise<unknown> => {
      if ('signal' in (options as object)) setTimeout(() => { controller.abort() }, 0)
      return Promise.resolve({
        revision: 'large',
        events: Array.from({ length: 1001 }, (_, seq) => ({ seq, type: 'step/start', time: 1 })),
        [Symbol.dispose]: () => { h.dispose('large') },
      })
    })
    const states = createColdTimelineStates(h.opts.ctx, DEFAULT_BOUNDS, { coldReads: OPEN_GATE, observe: () => observer })
    await expect(states.stateOf('large', { fullHistory: true, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(await states.stateOf('large', { fullHistory: true })).not.toBeNull()
    expect(h.dispose).toHaveBeenCalledTimes(2)
  })

  test('checks fleet membership before reading a child and reports missing children independently', async () => {
    const h = harness()
    const { diagnose, inspect } = createEvidenceReaders({ ...h.opts, prepare: () => Promise.resolve(undefined) })
    expect(await inspect.fleetBranchOf('target', 'unrelated')).toBeNull()
    expect(h.read).toHaveBeenCalledTimes(1)
    expect(await inspect.fleetBranchOf('target', childId)).toMatchObject({
      childSessionId: childId,
      childAvailable: true,
      delegation: { seq: 12, to: childId },
      settled: { kind: 'settled', report: 'Could not finish.' },
      descriptor: { mode: 'one-shot', label: 'Review' },
      prompt: 'Inspect this',
      closingSummary: 'Found the cause',
      messageCount: 3,
      toolErrors: 1,
    })
    expect(await inspect.fleetBranchOf('target', 'missing-child')).toMatchObject({ childAvailable: false })
    const tool = createDiagnoseSessionTool(diagnose)
    expect(await tool.execute({ sessionId: 'target', parts: ['delegation'] }, {})).toMatchObject({
      ok: true, session: { isLive: true }, delegationSummary: { analyzedChildCount: 1, totalChildCount: 2 },
    })
    expect(await tool.execute({ sessionId: childId, parts: ['semantics'] }, {})).toMatchObject({
      ok: true, session: { source: 'codex', isLive: false, revision: 'child-rev' },
    })
    expect(h.dispose.mock.calls.map(([id]) => id)).toContain('missing-child')
  })

  test('finds older branch settlements and uses the child’s own prompt and transcript', async () => {
    const notices = Array.from({ length: 100 }, (_, index) => userMessage(
      20 + index, [{ type: 'text', text: 'Other child finished' }], { kind: 'subagent-settled', senderSessionId: 'other' } as never,
    ))
    const h = harness([
      ...sample(),
      ...notices,
      userMessage(121, [], { kind: 'subagent-settled', senderSessionId: childId } as never),
      { type: 'user/message', seq: 122, time: 0 },
    ])
    h.active.inherited = 1
    h.observations.set(childId, [
      userMessage(0, [{ type: 'text', text: 'Inherited task' }], { kind: 'user' }),
      userMessage(1, [{ type: 'text', text: 'Actual brief' }], { kind: 'user' }),
      assistantMessage(2, {}),
    ])
    const { inspect } = createEvidenceReaders(h.opts)
    const data = await inspect.fleetBranchOf('target', childId)
    expect(data).toMatchObject({ prompt: 'Actual brief', messageCount: 2, settled: { seq: 14 } })
    h.active.failChild = true
    expect(await inspect.fleetBranchOf('target', childId)).toMatchObject({ childAvailable: false, settled: { seq: 14 } })
    h.active.inherited = 0
    h.active.failChild = false
    const remoteParent = 'ext:paseo@gpu:parent-1'
    const remoteChild = 'ext:codex@gpu:child-1'
    h.observations.set(remoteParent, [
      { type: 'subagent/catalog', seq: 0, time: 0, data: { childId: remoteChild, childCreatedAt: 1, mode: 'one-shot', label: 'Remote' } },
      userMessage(1, [{ type: 'text', text: 'Remote finished' }], { kind: 'subagent-settled', senderSessionId: 'ext:codex:child-1' } as never),
    ])
    h.observations.set(remoteChild, [userMessage(0, [{ type: 'text', text: 'Remote brief' }], { kind: 'user' })])
    expect(await inspect.fleetBranchOf(remoteParent, remoteChild)).toMatchObject({
      childSessionId: remoteChild, settled: { seq: 1, text: 'Remote finished' },
    })
  })

  test('returns unavailable results for missing state, denied reads and a missing observation service', async () => {
    const h = harness()
    h.sessions.get.mockReturnValue({})
    const { diagnose, inspect } = createEvidenceReaders(h.opts)
    expect(await diagnose.factsOf?.('gone')).toBeNull()
    expect(h.shadow).toHaveBeenCalledWith('gone')
    h.shadow.mockRejectedValueOnce(new Error('shadow unloaded'))
    expect(await diagnose.factsOf?.('gone')).toBeNull()
    await expect(diagnose.factsOf?.('gone', AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
    expect(await inspect.deltaOf('gone', 0, null)).toBeNull()
    expect(await inspect.stepOf('gone', 0)).toBeNull()
    expect(await inspect.eventsOf('gone', { limit: 1 })).toBeNull()
    expect(await inspect.commandsOf('gone', { limit: 1 })).toBeNull()
    h.stateOf.mockResolvedValue({ state: createTimelineState(), headers: [], header: undefined })
    h.active.observe = false
    expect(await inspect.stepOf('gone', 0)).toBeNull()
    expect(h.read).not.toHaveBeenCalled()
    const denied = createEvidenceReaders({ ...h.opts, coldReads: SKIP_GATE })
    expect(await denied.inspect.fleetBranchOf('target', childId)).toBeNull()
    expect(await denied.inspect.stepOf('target', 0)).toBeNull()
    expect(h.read).not.toHaveBeenCalled()
  })

  test('releases leases on cancelled and malformed observations and isolates failing evidence reads', async () => {
    const h = harness()
    h.stateOf.mockResolvedValue({ state: createTimelineState(), headers: [], header: undefined })
    const { inspect } = createEvidenceReaders(h.opts)
    const controller = new AbortController()
    h.active.abort = () => { controller.abort() }
    await expect(inspect.stepOf('target', 0, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(h.dispose).toHaveBeenCalledOnce()
    h.read.mockRejectedValueOnce(new Error('I/O failure'))
    const tool = createInspectEvidenceTool(inspect)
    expect(await tool.execute({ sessionId: 'target', view: 'step', seq: 0 }, {})).toMatchObject({
      ok: false, error: 'evidence_unavailable',
    })
    expect(await inspect.stepOf('target', 0)).toBeNull()
    expect(h.dispose).toHaveBeenCalledTimes(2)
  })
})
