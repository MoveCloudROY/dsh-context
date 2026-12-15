import { expect, test, vi } from 'vitest'
import { createDiagnoseSessionTool, DIAGNOSE_PARTS, DIAGNOSE_SESSION_TOOL_NAME, type DiagnoseSessionDeps, type DiagnoseSessionFacts } from '../../src/host/agent/diagnoseSessionTool'
import { analyzeSemantics } from '../../src/host/analysis/semantics'
import { analyzeSkills } from '../../src/host/analysis/skills'
import { makeColdReadGate } from '../../src/host/coldRead'
import { OPEN_GATE } from './helpers/ctx'

type Observation = NonNullable<Awaited<ReturnType<DiagnoseSessionDeps['observe']>>>

function observed(events: readonly unknown[] = [], fields: Partial<Observation> = {}) {
  return { events, release: vi.fn(), ...fields }
}

function fixture(observation: Observation, options: Partial<DiagnoseSessionDeps> = {}) {
  const observe = vi.fn<DiagnoseSessionDeps['observe']>().mockResolvedValue(observation)
  return { observe, tool: createDiagnoseSessionTool({ coldReads: OPEN_GATE, observe, ...options }) }
}

const metrics: DiagnoseSessionFacts = {
  steps: 2, turns: 1, totalTokens: 200, inputTokens: 60, outputTokens: 30, cacheReadTokens: 100,
  compactions: 1, prunes: 0, injects: 1, modelSwitches: 0,
}

function event(seq: number, type: string, data: Record<string, unknown> = {}, time = seq * 10) {
  return { seq, type, data, time }
}

function catalog(seq: number, childId: string) {
  return event(seq, 'subagent/catalog', { childId, childCreatedAt: seq * 10, mode: 'one-shot' })
}

function skill(seq: number, name: string) {
  return event(seq, 'user/message', { id: `skill-${seq}`, source: { kind: 'skill-invocation', name }, content: [{ type: 'text', text: 'Always verify results.' }] })
}

function assistant(seq: number, reasoning: string, inputTokens = 10, step = seq) {
  return event(seq, 'assistant/message', {
    turn: 1, step, usage: { inputTokens, outputTokens: 8 },
    message: { content: [{ type: 'reasoning', text: reasoning }, { type: 'text', text: 'Done.' }] },
  })
}

function toolCall(seq: number, name: string, args: object, failed = false) {
  const callId = `call-${seq}`
  return [event(seq, 'tool/call', { callId, name, arguments: JSON.stringify(args) }),
    event(seq + 1, 'tool/result', { message: { source: { callId }, toolCallId: callId, isError: failed, content: [] } })]
}

function settled(seq: number, childId: string, stopReason = 'error') {
  return event(seq, 'user/message', {
    source: { kind: 'subagent-settled', senderSessionId: childId, stopReason }, content: [{ type: 'text', text: 'Report delivered.' }],
  })
}

test('defines a read-only tool and returns anchored findings with facts from the calling session', async () => {
  const events = [
    event(0, 'user/message', { content: [{ type: 'text', text: 'Update the report.' }] }),
    skill(1, 'formatting'), assistant(2, 'Examine `src/report.ts` or start over.'),
    ...toolCall(3, 'edit', { path: 'update.ts' }), catalog(5, 'worker'),
    assistant(6, 'Finish.', 30),
  ]
  const root = observed(events, { header: { title: 'Old title', cwd: '/repo', model: 'reasoner' }, revision: '5', isLive: true })
  const child = observed([event(0, 'turn/end', { reason: { kind: 'error' } }, 100)])
  const observe = vi.fn<DiagnoseSessionDeps['observe']>(async id => id === 'root' ? root : child)
  const factsOf = vi.fn<NonNullable<DiagnoseSessionDeps['factsOf']>>().mockResolvedValue({
    ...metrics, title: 'Report', provider: 'deepseek', costUsd: 0.25, peakOccupancy: 40, activeMs: 120,
    toolBusyMs: 50, waitMs: 20, decodeMs: 10,
    topTools: [{ name: 'edit', calls: 1 }, { name: 'bash', calls: 2, tokens: 20, ms: 50 }],
    topSpikes: [{ step: 6, seq: 6, deltaTokens: 20, totalTokens: 30 }],
  })
  const coldReads = makeColdReadGate(() => ({ used: 0, limit: 100 }))
  const admit = vi.spyOn(coldReads, 'admit')
  const tool = createDiagnoseSessionTool({ coldReads, observe, factsOf })
  expect(tool).toMatchObject({ name: DIAGNOSE_SESSION_TOOL_NAME, timeoutMs: 30_000, parameters: {
    type: 'object', additionalProperties: false, properties: { parts: { items: { enum: DIAGNOSE_PARTS } } },
  }, output: { schema: { type: 'object' } } })
  expect(tool.isConcurrencySafe()).toBe(true)

  const result = await tool.execute({}, { agent: { id: 'root' } })
  const semantics = analyzeSemantics(events)
  const skills = analyzeSkills(events)
  expect(result).toMatchObject({ ok: true, truncated: false,
    session: { sessionId: 'root', source: 'dsh', title: 'Report', cwd: '/repo', model: 'reasoner', provider: 'deepseek', revision: '5', isLive: true },
    metrics: { ...metrics, cacheReadRatio: 100 / 170, costUsd: 0.25, peakOccupancy: 40, activeMs: 120, toolBusyMs: 50, waitMs: 20, decodeMs: 10 },
    topTokenDrivers: { tools: [{ name: 'edit', calls: 1 }, { name: 'bash', calls: 2, tokens: 20, ms: 50 }],
      spikes: [{ step: 6, seq: 6, deltaTokens: 20, totalTokens: 30 }] },
    health: { wasteShare: semantics.categories.waste.share, reworkShare: semantics.categories.rework.share, cotFidelity: 'plaintext',
      loopCount: 0, driftCount: 1, unusedSkillCount: 1, delegationBranches: 1, failedBranches: 1, reviewLoops: 0 },
    skillsSummary: { distinctSkills: 1, residencyTokens: skills.residencyTokens,
      rows: [{ name: 'formatting', loadedSeq: 1, residencyTokens: skills.residencyTokens, utilization: 'unused' }] },
    delegationSummary: { branchCount: 1, failedBranches: [{ dispatchSeq: 5, childId: 'worker' }], analyzedChildCount: 1, totalChildCount: 1 },
  })
  expect(result.findings).toEqual(expect.arrayContaining([
    expect.objectContaining({ source: 'cot', kind: 'plan-drift', severity: 'rework', seq: 2, step: 2, interactionIndex: 1 }),
    { source: 'taskFlow', kind: 'unverified-changes', seq: 3, detail: '1 changes without verification', severity: 'rework' },
    expect.objectContaining({ kind: 'context-growth', seq: 6, detail: '20 tokens added during implement, starting at seq 3' }),
  ]))
  expect((result.findings as unknown[])[0]).toMatchObject({ kind: 'failed', severity: 'high', seq: 5, childId: 'worker' })
  expect(admit).toHaveBeenCalledOnce()
  expect(observe.mock.calls).toEqual([['root', undefined], ['worker', undefined]])
  expect(factsOf).toHaveBeenCalledExactlyOnceWith('root', undefined)
  expect(root.release).toHaveBeenCalledOnce()
  expect(child.release).toHaveBeenCalledOnce()
  expect(tool.output.render({}, result)).toEqual([{ type: 'text', text: JSON.stringify(result) }])
  expect(JSON.parse(JSON.stringify(result))).toStrictEqual(result)
})

test('rejects malformed arguments before reading', async () => {
  const { tool, observe } = fixture(observed())
  for (const args of [null, [], 3]) await expect(tool.execute(args, {})).rejects.toThrow('arguments must be an object')
  for (const args of [{}, { sessionId: ' ' }, { sessionId: null }, { sessionId: 'ext:codex:../bad' }, { sessionId: 'x'.repeat(513) }]) {
    await expect(tool.execute(args, {})).rejects.toThrow('valid sessionId')
  }
  for (const parts of [[], ['unknown'], 'summary', Array<unknown>(1)]) {
    await expect(tool.execute({ sessionId: 'root', parts }, {})).rejects.toThrow('parts must be')
  }
  for (const maxFindings of [1.5, '2', 0, 65]) {
    await expect(tool.execute({ sessionId: 'root', maxFindings }, {})).rejects.toThrow('maxFindings must be')
  }
  expect(observe).not.toHaveBeenCalled()
})

test('returns a structured failure for a missing or unreadable parent', async () => {
  const badEvents = observed(null as unknown as readonly unknown[])
  const observe = vi.fn<DiagnoseSessionDeps['observe']>().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('Disk error')).mockResolvedValue(badEvents)
  const factsOf = vi.fn<NonNullable<DiagnoseSessionDeps['factsOf']>>()
  const tool = createDiagnoseSessionTool({ coldReads: OPEN_GATE, observe, factsOf })
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await tool.execute({ sessionId: 'requested' }, { agent: { id: 'other' } })
    expect(result).toStrictEqual({ ok: false, error: 'session_not_found', sessionId: 'requested' })
  }
  expect(observe).toHaveBeenCalledTimes(3)
  expect(badEvents.release).toHaveBeenCalledOnce()
  expect(factsOf).not.toHaveBeenCalled()
})

test('reports a cold read skip under heap pressure without reading the session or facts', async () => {
  const coldReads = makeColdReadGate(() => ({ used: 80, limit: 100 }))
  const factsOf = vi.fn<NonNullable<DiagnoseSessionDeps['factsOf']>>()
  const { tool, observe } = fixture(observed(), { coldReads, factsOf })
  expect(await tool.execute({}, { agent: { id: 'current' } })).toStrictEqual({
    ok: false, error: 'cold_read_skipped', sessionId: 'current',
  })
  expect(observe).not.toHaveBeenCalled()
  expect(factsOf).not.toHaveBeenCalled()
})

test.each([
  { id: 'ext:codex:c', header: {}, source: 'codex', fidelity: 'summary' },
  { id: 'ext:paseo:p', header: {}, source: 'paseo', fidelity: 'none' },
  { id: 'ext:paseo@remote:p', header: { id: 'ext:codex@remote:c' }, source: 'codex', fidelity: 'summary' },
  { id: 'ext:paseo@remote:p', header: { id: 'ext:codex@other:c' }, source: 'paseo', fidelity: 'none' },
])('uses the applicable reasoning fidelity for $id with header $header', async ({ id, source, fidelity, header }) => {
  const factsOf = vi.fn<NonNullable<DiagnoseSessionDeps['factsOf']>>()
  const { tool, observe } = fixture(observed([assistant(0, 'Consider the approach.'), catalog(1, 'ignored')], { header }), { factsOf })
  expect(await tool.execute({ sessionId: id, parts: ['cot', 'cot'] }, {})).toStrictEqual({
    ok: true, truncated: false, findings: [], session: { sessionId: id, source, isLive: false },
    health: { cotFidelity: fidelity, loopCount: 0, driftCount: 0 },
  })
  expect(observe).toHaveBeenCalledExactlyOnceWith(id, undefined)
  expect(factsOf).not.toHaveBeenCalled()
})

test('checks the first sixteen distinct direct children and releases all readable leases', async () => {
  const ids = Array.from({ length: 18 }, (_, index) => `child-${index}`)
  const root = observed([catalog(0, 'inherited'), null, event(2, 'subagent/catalog'), catalog(3, 'ext:codex:../bad'),
    catalog(4, 'root'), catalog(5, ids[0]), ...ids.map((id, index) => catalog(index + 6, id))], { inheritedEventCount: 1 })
  const failedRelease = observed([], { release: vi.fn(() => { throw new Error('Release failure') }) })
  const badEvents = observed(false as unknown as readonly unknown[])
  const child = observed()
  const observe = vi.fn<DiagnoseSessionDeps['observe']>().mockResolvedValueOnce(root).mockRejectedValueOnce(new Error('Unreadable'))
    .mockResolvedValueOnce(null).mockResolvedValueOnce(badEvents).mockResolvedValueOnce(failedRelease).mockResolvedValue(child)
  const tool = createDiagnoseSessionTool({ coldReads: OPEN_GATE, observe })
  expect(await tool.execute({ sessionId: 'root', parts: ['delegation'] }, {})).toMatchObject({ truncated: true,
    delegationSummary: { analyzedChildCount: 13, totalChildCount: 18, peakConcurrency: 0 },
  })
  expect(observe.mock.calls.map(([id]) => id)).toEqual(['root', ...ids.slice(0, 16)])
  expect(root.release).toHaveBeenCalledOnce()
  expect(badEvents.release).toHaveBeenCalledOnce()
  expect(failedRelease.release).toHaveBeenCalledOnce()
  expect(child.release).toHaveBeenCalledTimes(12)
})

test('does not read after cancellation before an admission or while queued', async () => {
  const stop = new AbortController()
  const gate = makeColdReadGate(() => ({ used: 0, limit: 100 }))
  let unblock = () => {}
  const wait = new Promise<void>((resolve) => { unblock = resolve })
  const blocking = gate.admit(() => wait)
  const { tool, observe } = fixture(observed(), { coldReads: gate })
  const run = tool.execute({ sessionId: 'root' }, { signal: stop.signal })
  stop.abort()
  unblock()
  await blocking
  await expect(run).rejects.toThrow('aborted')
  await expect(tool.execute({}, { signal: stop.signal })).rejects.toThrow('aborted')
  expect(observe).not.toHaveBeenCalled()
})

test.each(['parent', 'child', 'facts', 'gate'] as const)('releases active reads when cancelled during %s', async (location) => {
  const stop = new AbortController()
  const root = observed([catalog(0, 'worker'), catalog(1, 'second')])
  const child = observed()
  const observe = vi.fn<DiagnoseSessionDeps['observe']>(async (id) => {
    if ((location === 'parent' && id === 'root') || (location === 'child' && id === 'worker')) stop.abort()
    return id === 'root' ? root : child
  })
  const coldReads = { async admit<T>(read: () => Promise<T>) {
    const outcome = await read()
    if (location === 'gate') stop.abort()
    return outcome
  } }
  const factsOf = vi.fn<NonNullable<DiagnoseSessionDeps['factsOf']>>(async () => {
    stop.abort()
    return null
  })
  const tool = createDiagnoseSessionTool({ coldReads, observe, factsOf })
  await expect(tool.execute({ sessionId: 'root' }, { signal: stop.signal })).rejects.toThrow('aborted')
  expect(root.release).toHaveBeenCalledOnce()
  expect(child.release).toHaveBeenCalledTimes({ parent: 0, child: 2, facts: 2, gate: 2 }[location])
  expect(factsOf).toHaveBeenCalledTimes(Number(location === 'facts'))
})

test('accepts omitted arguments using the calling session and rejects unknown arguments', async () => {
  const { tool } = fixture(observed([assistant(0, 'Done.')]))
  const report = await tool.execute(undefined, { agent: { id: 'caller' } })
  expect(report.ok).toBe(true)
  expect((report.session as { sessionId: string }).sessionId).toBe('caller')
  await expect(tool.execute({ sessionId: 'caller', extra: true }, {})).rejects.toThrow('Unknown diagnosis argument "extra"')
})

test('preserves top token drivers and the highest priority findings when a multibyte report reaches the JSON budget', async () => {
  const name = '🧪'.repeat(130)
  const events = [catalog(0, 'worker'), settled(1, 'worker'), ...Array.from({ length: 60 }, (_, index) => skill(index + 2, `${index}${name}`)),
    assistant(62, 'Consider `src/report.ts`.')]
  const topTools = Array.from({ length: 8 }, (_, index) => ({ name: `${index}${name.slice(0, 200)}`, calls: 8 - index }))
  const topSpikes = Array.from({ length: 8 }, (_, index) => ({ step: 62 - index, seq: 62 - index, deltaTokens: 10 - index, totalTokens: 20 }))
  const { tool } = fixture(observed(events), { factsOf: async () => ({ ...metrics, title: name, topTools, topSpikes }) })
  const full = await tool.execute({ sessionId: 'root', maxFindings: 64 }, {})
  const json = JSON.stringify(full)
  expect(JSON.parse(json)).toStrictEqual(full)
  expect(Buffer.byteLength(json)).toBeLessThanOrEqual(12_288)
  expect(json.length).toBeLessThan(Buffer.byteLength(json))
  expect(full).toMatchObject({ truncated: true, metrics, health: { unusedSkillCount: 60, failedBranches: 1 } })
  expect(full.topTokenDrivers).toStrictEqual({ tools: topTools, spikes: topSpikes })
  expect((full.findings as unknown[]).length).toBeLessThan(61)
  const limited = await tool.execute({ sessionId: 'root', maxFindings: 1 }, {})
  expect(limited).toMatchObject({ truncated: true, findings: [{ kind: 'failed', seq: 0, severity: 'high' }] })
  expect((full.findings as unknown[])[0]).toMatchObject({ kind: 'failed', seq: 0, severity: 'high' })
})

test.each([[9, 8, true], [8, 9, true], [8, 8, false]] as const)(
  'caps %i token spikes and %i tools at eight each with truncated set to %s', async (spikeCount, toolCount, truncated) => {
    const topSpikes = Array.from({ length: spikeCount }, (_, index) => ({ step: index, seq: index, deltaTokens: 20 - index, totalTokens: 30 }))
    const topTools = Array.from({ length: toolCount }, (_, index) => ({ name: `tool-${index}`, calls: 10 - index }))
    const { tool } = fixture(observed(), { factsOf: async () => ({ ...metrics, topSpikes, topTools }) })
    const result = await tool.execute({ sessionId: 'root', parts: ['summary'] }, {})
    expect(result.truncated).toBe(truncated)
    expect(result.topTokenDrivers).toStrictEqual({ spikes: topSpikes.slice(0, 8), tools: topTools.slice(0, 8) })
  },
)

test('reports task rework without requiring CoT or timeline facts', async () => {
  const events = [
    ...toolCall(0, 'edit', { path: 'app.ts' }), ...toolCall(2, 'bash', { command: 'pnpm test' }, true),
    ...toolCall(4, 'edit', { path: 'app.ts' }), ...toolCall(6, 'bash', { command: 'pnpm test' }, true),
    ...toolCall(8, 'edit', { path: 'app.ts' }), ...toolCall(10, 'bash', { command: 'pnpm test' }),
  ]
  const { tool } = fixture(observed(events))
  expect(await tool.execute({ sessionId: 'root', parts: ['taskFlow'] }, {})).toMatchObject({
    health: { loopCount: 2 }, findings: [{ seq: 8, source: 'taskFlow', severity: 'high', kind: 'rework-loop', detail: '2 rework cycles' }],
  })
})

test('returns review anchors for a remote child and keeps a failed launch that has no child ID', async () => {
  const worker = 'ext:codex@remote:worker'
  const draft = assistant(0, 'Consider `src/draft.ts`.')
  const events = [event(0, draft.type, { message: draft.data.message }),
    ...toolCall(1, 'subagent', { prompt: 'Check A.' }, true),
    catalog(3, worker), settled(4, worker, 'completed'),
    event(5, 'assistant/message', { message: { content: [{ type: 'text', text: 'I reviewed the result.' }] } }),
    ...toolCall(6, 'send_message', { agent: worker, message: 'Fix the issue.' }), settled(8, worker, 'completed'),
  ]
  const root = observed(events)
  const child = observed()
  const observe = vi.fn<DiagnoseSessionDeps['observe']>().mockResolvedValueOnce(root).mockResolvedValue(child)
  const tool = createDiagnoseSessionTool({ coldReads: OPEN_GATE, observe })
  const result = await tool.execute({ sessionId: 'ext:codex@remote:parent', parts: ['cot', 'delegation'] }, {})
  expect(result).toMatchObject({
    delegationSummary: { failedBranches: [{ dispatchSeq: 1, returnSeq: 2 }], reviewLoops: [{ childId: worker, dispatchSeq: 3, reviewSeq: 5, fixSeq: 6 }] },
    findings: [{ seq: 1, kind: 'failed' }, { seq: 0, kind: 'plan-drift' }],
  })
  expect(observe.mock.calls.map(([id]) => id)).toEqual(['ext:codex@remote:parent', worker])
  expect(JSON.parse(JSON.stringify(result))).toStrictEqual(result)
})

test('uses complete aggregates when analyzer caps omit individual rows', async () => {
  const events = [
    ...Array.from({ length: 260 }, (_, index) => skill(index, `skill${index}`)),
    ...Array.from({ length: 70 }, (_, index) => assistant(index + 260, `Consider \`src/file${index}.ts\` or start over.`)),
    ...Array.from({ length: 258 }, (_, index) => catalog(index + 330, `child-${index}`)),
    settled(588, 'child-257'),
  ]
  const factsOf = async () => ({ ...metrics, costUsd: Number.NaN, title: '', outputTokens: 200 })
  const { tool } = fixture(observed(events), { factsOf })
  const completeCount = await tool.execute({ sessionId: 'root', maxFindings: 1 }, {})
  expect(completeCount).toMatchObject({ truncated: true, health: { unusedSkillCount: null, driftCount: null, delegationBranches: 258, failedBranches: 1 } })
  expect(completeCount).not.toHaveProperty('metrics.costUsd')
  expect(completeCount).not.toHaveProperty('metrics.cacheReadRatio')
  expect(completeCount).not.toHaveProperty('session.title')
  const moreFailures = [...events, ...Array.from({ length: 66 }, (_, index) => settled(index + 589, `child-${index}`))]
  const capped = fixture(observed(moreFailures))
  expect(await capped.tool.execute({ sessionId: 'root', parts: ['delegation'] }, {})).toMatchObject({
    truncated: true, health: { delegationBranches: 258, failedBranches: null },
  })
})
