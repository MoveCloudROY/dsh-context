import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { ANALYSIS_ROUTE as CLIENT_ROUTE } from '../../src/client/apiRoutes'
import * as cot from '../../src/host/analysis/cot'
import * as delegation from '../../src/host/analysis/delegation'
import { ANALYSIS_ROUTE, watchAnalysisChannel } from '../../src/host/analysis/route'
import * as skills from '../../src/host/analysis/skills'
import * as taskFlow from '../../src/host/analysis/taskFlow'
import { makeColdReadGate } from '../../src/host/coldRead'
import { ExternalCorpus } from '../../src/host/external/corpus'
import { RemoteMirrorManager } from '../../src/host/external/remoteMirror'
import { mergeTopology } from '../../src/host/external/topology'
import { apply } from '../../src/host/index'
import * as version from '../../src/host/version'
import { ANALYSIS_PARTS, ANALYSIS_VERSION, type AnalysisRequest, type SessionAnalysisResponse } from '../../src/shared/analysis'
import { connectionOf, fakeCtx, OPEN_GATE, postJson, postRequest, type FakeCtx } from './helpers/ctx'

const cleanup: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

function track(fake: FakeCtx): FakeCtx {
  cleanup.push(fake.dispose)
  return fake
}

function mount(observeSession: (id: string, options: unknown) => Promise<unknown>, options: Parameters<typeof watchAnalysisChannel>[1] = {}) {
  const fake = track(fakeCtx({ connection: connectionOf(), sessionQuery: { observeSession } }))
  watchAnalysisChannel(fake.ctx, { coldReads: OPEN_GATE, ...options })
  return fake
}

function routeOf(fake: FakeCtx) {
  const route = fake.routes.get(ANALYSIS_ROUTE)
  assert.ok(route?.fetch)
  return route
}

function post(fake: FakeCtx, body: unknown) {
  return postJson(routeOf(fake), ANALYSIS_ROUTE, body)
}

async function analysis(fake: FakeCtx, body: AnalysisRequest): Promise<SessionAnalysisResponse> {
  const reply = await post(fake, body)
  assert.equal(reply.ok, true, JSON.stringify(reply.error))
  assert.ok(reply.value)
  return reply.value as SessionAnalysisResponse
}

function assistant(seq: number, time = seq, totalTokens = 20) {
  return {
    seq, time, type: 'assistant/message',
    data: { message: { content: [{ type: 'reasoning', text: 'Review the file.' }, { type: 'text', text: 'Done.' }] }, usage: { totalTokens } },
  }
}

function catalog(seq: number, childId: unknown) {
  return { seq, time: seq, type: 'subagent/catalog', data: { childId, childCreatedAt: seq, mode: 'one-shot' } }
}

test('registers a buffered POST at the client-relative path and validates the entire request before reading', async () => {
  const observe = vi.fn()
  const prepare = vi.fn()
  const fake = mount(observe, { prepare })
  expect(ANALYSIS_ROUTE).toBe(`/${CLIENT_ROUTE}`)
  expect(routeOf(fake)).toMatchObject({ path: ANALYSIS_ROUTE, methods: ['POST'], requestBody: 'buffered' })
  for (const body of ['{', 'null', [], {}, { sessionId: '' }, { sessionId: 1 }, { sessionId: 'ext:codex:../bad' },
    { sessionId: 'native', parts: null }, { sessionId: 'native', parts: 'cot' }, { sessionId: 'native', parts: [] },
    { sessionId: 'native', parts: ['cot', 'toString'] }, { sessionId: 'native', parts: [1] }]) {
    expect(await post(fake, body)).toMatchObject({ ok: false, error: { code: 'dsh-context/bad-request' } })
  }
  expect(prepare).not.toHaveBeenCalled()
  expect(observe).not.toHaveBeenCalled()
  fake.dispose()
  expect(fake.routes.has(ANALYSIS_ROUTE)).toBe(false)
})

test('prepares topology before the cold read gate and returns null when admission is skipped', async () => {
  const gate = makeColdReadGate(() => ({ used: 80, limit: 100 }))
  const admit = vi.spyOn(gate, 'admit')
  const prepare = vi.fn(async (id: string) => {
    await Promise.resolve()
    expect(admit).not.toHaveBeenCalled()
    expect(id).toBe('native')
    return undefined
  })
  const observe = vi.fn()
  const fake = mount(observe, { coldReads: gate, prepare })
  expect(await post(fake, { sessionId: 'native' })).toEqual({ ok: true, value: null })
  expect(prepare).toHaveBeenCalledExactlyOnceWith('native')
  expect(admit).toHaveBeenCalledOnce()
  expect(observe).not.toHaveBeenCalled()
})

test('degrades when the observer is absent or lacks an event log and disposes malformed leases', async () => {
  const noQuery = track(fakeCtx({ connection: connectionOf() }))
  watchAnalysisChannel(noQuery.ctx)
  expect(await post(noQuery, { sessionId: 'native' })).toEqual({ ok: true, value: null })
  const release = vi.fn()
  const observe = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ events: 1, [Symbol.dispose]: release })
  const fake = mount(observe)
  for (let i = 0; i < 2; i++) expect(await post(fake, { sessionId: 'native' })).toEqual({ ok: true, value: null })
  expect(release).toHaveBeenCalledOnce()
})

test('reuses computed parts, returns only requested parts, and invalidates on a new parent revision', async () => {
  const analyzeCot = vi.spyOn(cot, 'analyzeCot')
  const analyzeSkills = vi.spyOn(skills, 'analyzeSkills')
  const analyzeTaskFlow = vi.spyOn(taskFlow, 'analyzeTaskFlow')
  const analyzeDelegation = vi.spyOn(delegation, 'analyzeDelegation')
  const release = vi.fn()
  let revision = 'r1'
  let events = [assistant(0)]
  const observe = vi.fn(async () => ({ events, revision, [Symbol.dispose]: release }))
  const fake = mount(observe)
  const first = await analysis(fake, { sessionId: 'native', parts: ['cot', 'cot'] })
  expect(first).toMatchObject({ version: ANALYSIS_VERSION, sessionId: 'native', revision, parts: { cot: { cotFidelity: 'plaintext' } } })
  expect(Object.keys(first.parts)).toEqual(['cot'])
  expect(analyzeCot).toHaveBeenCalledOnce()
  expect(analyzeSkills).not.toHaveBeenCalled()
  const all = await analysis(fake, { sessionId: 'native' })
  expect(Object.keys(all.parts)).toEqual([...ANALYSIS_PARTS])
  expect(all.parts.cot).toStrictEqual(first.parts.cot)
  expect(await analysis(fake, { sessionId: 'native' })).toStrictEqual(all)
  for (const analyze of [analyzeCot, analyzeSkills, analyzeTaskFlow, analyzeDelegation]) expect(analyze).toHaveBeenCalledOnce()
  revision = 'r2'
  events = [...events, assistant(1)]
  const updated = await analysis(fake, { sessionId: 'native', parts: ['skills', 'cot'] })
  expect(updated).toMatchObject({ revision, parts: { skills: { steps: 2 } } })
  expect(updated.parts.cot?.reasoningTokens).toBeGreaterThan(first.parts.cot!.reasoningTokens)
  expect(analyzeCot).toHaveBeenCalledTimes(2)
  expect(analyzeSkills).toHaveBeenCalledTimes(2)
  expect(analyzeTaskFlow).toHaveBeenCalledOnce()
  expect(analyzeDelegation).toHaveBeenCalledOnce()
  expect(observe.mock.calls).toEqual(Array.from({ length: 4 }, () => ['native', { projectionMode: 'none' }]))
  expect(release).toHaveBeenCalledTimes(4)
})

test('recomputes live cuts without a durable revision and omits absent wire fields', async () => {
  let current = [assistant(0)]
  const fake = mount(async () => ({ source: 'live', events: current, cursor: 0, inheritedEventCount: 'invalid' }))
  const first = await analysis(fake, { sessionId: 'native', parts: ['cot', 'delegation'] })
  expect(first).not.toHaveProperty('revision')
  current = [assistant(0), assistant(1)]
  const second = await analysis(fake, { sessionId: 'native', parts: ['cot'] })
  expect(second.parts.cot?.reasoningTokens).toBeGreaterThan(first.parts.cot!.reasoningTokens)
  expect(Object.keys(second.parts)).toEqual(['cot'])
})

test('invalidates a reused revision when the native persistence provider changes', async () => {
  let identity = Symbol('first')
  let events = [assistant(0)]
  const fake = track(fakeCtx({
    connection: connectionOf(), sessionQuery: { observeSession: async () => ({ events, revision: 'same' }) },
  }, { serviceGetters: { sessionPersistence: () => ({ identity }) } }))
  watchAnalysisChannel(fake.ctx, { coldReads: OPEN_GATE })
  const request = { sessionId: 'native', parts: ['cot'] } as const
  const first = await analysis(fake, request)
  identity = Symbol('second')
  events = [...events, assistant(1)]
  const second = await analysis(fake, request)
  expect(second.parts.cot?.reasoningTokens).toBeGreaterThan(first.parts.cot!.reasoningTokens)
})

test('yields to timers between computed parts on long logs and still reads the tail', async () => {
  const order: string[] = []
  const analyze = cot.analyzeCot
  vi.spyOn(cot, 'analyzeCot').mockImplementation((events, options) => {
    order.push('cot')
    setTimeout(() => { order.push('timer') }, 0)
    return analyze(events, options)
  })
  const original = taskFlow.analyzeTaskFlow
  vi.spyOn(taskFlow, 'analyzeTaskFlow').mockImplementation((events, options) => {
    order.push('taskFlow')
    return original(events, options)
  })
  const events = Array.from({ length: 2000 }, (_, seq) => ({ seq, time: seq, type: 'unknown', data: {} }))
  const fake = mount(async () => ({ events: [...events, assistant(2000)], revision: 'long' }))
  const result = await analysis(fake, { sessionId: 'native', parts: ['cot', 'taskFlow'] })
  expect(order).toEqual(['cot', 'timer', 'taskFlow'])
  expect(result.parts.cot).toMatchObject({ cotFidelity: 'plaintext', steps: [{ seq: 2000 }] })
  expect(await analysis(fake, { sessionId: 'native', parts: ['cot', 'taskFlow'] })).toStrictEqual(result)
  expect(order).toHaveLength(3)
})

test('observes at most sixty-four distinct direct children and reports coverage while skipping inherited, invalid, and self references', async () => {
  const ids = Array.from({ length: 65 }, (_, i) => `child-${i}`)
  const events = ['inherited', 'root', '', 4, 'ext:codex:..', ids[0], ...ids].map((id, seq) => catalog(seq, id))
  const releases = vi.fn()
  const observe = vi.fn(async (id: string, _options: unknown) => id === 'root'
    ? { events, inheritedEventCount: 1, revision: 'parent' }
    : { events: [assistant(0, 100)], revision: 'child', [Symbol.dispose]: () => { releases(id) } })
  const fake = mount(observe)
  const result = await analysis(fake, { sessionId: 'root', parts: ['delegation', 'semantics'] })
  expect(observe.mock.calls).toEqual(['root', ...ids.slice(0, 64)].map(id => [id, { projectionMode: 'none' }]))
  expect(releases.mock.calls.flat()).toEqual(ids.slice(0, 64))
  expect(result.parts.delegation?.analyzedChildCount).toBe(64)
  expect(result.parts.delegation?.totalChildCount).toBe(65)
  expect(result.parts.delegation?.branches.find(branch => branch.childId === ids[0])).toMatchObject({ childTokens: 20 })
  expect(result.parts.delegation?.branches.find(branch => branch.childId === ids[64])).not.toHaveProperty('childTokens')
  expect(result.parts.semantics).toMatchObject({ stepCount: 0 })
})

test('revalidates child revisions independently and retries unavailable children without caching their partial analysis', async () => {
  const analyzeDelegation = vi.spyOn(delegation, 'analyzeDelegation')
  const analyzeCot = vi.spyOn(cot, 'analyzeCot')
  const releases = vi.fn()
  let child: unknown = null
  const makeChild = (totalTokens: number, revision?: string) => ({
    events: [assistant(0, 100, 1000), assistant(1, 110, totalTokens)], inheritedEventCount: 1,
    ...(revision === undefined ? {} : { revision }), [Symbol.dispose]: releases,
  })
  const fake = mount(async (id) => {
    if (id === 'root') return { events: [catalog(0, 'child')], revision: 'parent' }
    if (child instanceof Error) throw child
    return child
  })
  const request = { sessionId: 'root', parts: ['delegation', 'cot'] } as const
  const unavailable = await analysis(fake, request)
  expect(unavailable.revision).toBeUndefined()
  expect(unavailable.parts.delegation?.branches[0]).not.toHaveProperty('childTokens')
  child = new Error('temporarily unavailable')
  const errored = await analysis(fake, request)
  expect(errored.revision).toBeUndefined()
  expect(errored.parts.delegation?.branches[0]).not.toHaveProperty('childTokens')
  child = makeChild(35, 'c1')
  const first = await analysis(fake, request)
  expect(first.revision).toBe('parent')
  expect(first.parts.delegation?.branches[0]).toMatchObject({ childTokens: 35 })
  expect(await analysis(fake, request)).toStrictEqual(first)
  expect(analyzeDelegation).toHaveBeenCalledTimes(3)
  child = makeChild(45, 'c2')
  expect((await analysis(fake, request)).parts.delegation?.branches[0]).toMatchObject({ childTokens: 45 })
  child = makeChild(60)
  const liveChild = await analysis(fake, request)
  expect(liveChild.revision).toBeUndefined()
  expect(liveChild.parts.delegation?.branches[0]).toMatchObject({ childTokens: 60 })
  child = makeChild(70)
  expect((await analysis(fake, request)).parts.delegation?.branches[0]).toMatchObject({ childTokens: 70 })
  expect(analyzeDelegation).toHaveBeenCalledTimes(6)
  expect(analyzeCot).toHaveBeenCalledOnce()
  expect(releases).toHaveBeenCalledTimes(5)
})

test('releases every lease when analysis throws, even if one child release throws', async () => {
  vi.spyOn(delegation, 'analyzeDelegation').mockImplementationOnce(() => { throw 'analysis failed' })
  const release = vi.fn((id: string) => {
    if (id === 'broken') throw new Error('release failed')
  })
  const fake = mount(async id => ({
    events: id === 'root' ? [catalog(0, 'broken'), catalog(1, 'healthy')] : [],
    [Symbol.dispose]: () => { release(id) },
  }))
  expect(await post(fake, { sessionId: 'root', parts: ['delegation'] })).toEqual({
    ok: false, error: { code: 'gateway/internal', message: 'analysis failed' },
  })
  expect(release.mock.calls.flat()).toEqual(['broken', 'healthy', 'root'])
  const failed = mount(async () => { throw new Error('parent unavailable') })
  expect(await post(failed, { sessionId: 'root' })).toEqual({
    ok: false, error: { code: 'gateway/internal', message: 'parent unavailable' },
  })
})

test('evicts the oldest session after eight entries and clears analysis after idle', async () => {
  vi.useFakeTimers()
  const analyzeCot = vi.spyOn(cot, 'analyzeCot')
  const fake = mount(async () => ({ events: [], revision: 'stable' }), { idleSweepMs: 10 })
  const read = (i: number) => analysis(fake, { sessionId: String(i), parts: ['cot'] })
  for (let i = 0; i < 9; i++) await read(i)
  await read(1)
  expect(analyzeCot).toHaveBeenCalledTimes(9)
  await read(0)
  expect(analyzeCot).toHaveBeenCalledTimes(10)
  await vi.advanceTimersByTimeAsync(10)
  await read(0)
  expect(analyzeCot).toHaveBeenCalledTimes(11)
})

test('serves an oversized analysis without retaining it in the byte-bounded cache', async () => {
  const value = taskFlow.analyzeTaskFlow([])
  value.tasks = [{ id: 'task', source: 'goal', title: 'a'.repeat(17 * 1024 * 1024), status: 'pending', createdSeq: 0, elapsedMs: 0, tokens: 0, steps: 0, files: [] }]
  const analyzeTaskFlow = vi.spyOn(taskFlow, 'analyzeTaskFlow').mockReturnValue(value)
  const fake = mount(async () => ({ events: [], revision: 'stable' }))
  const fetch = routeOf(fake).fetch!
  for (let i = 0; i < 2; i++) {
    const response = await fetch(postRequest(ANALYSIS_ROUTE, { sessionId: 'native', parts: ['taskFlow'] }))
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await response.body!.cancel()
  }
  expect(analyzeTaskFlow).toHaveBeenCalledTimes(2)
})

function boot(services: Record<string, unknown> = {}) {
  const projections = { register: vi.fn(), snapshot: vi.fn() }
  const fake = track(fakeCtx({ connection: connectionOf(), ...services }, { sessionProjections: projections }))
  Object.assign(fake.ctx, { fiber: { name: 'dsh-context' } })
  return fake
}

test('mounts the analysis route only after baseline admission', () => {
  vi.spyOn(version, 'detectHarnessVersion').mockReturnValue('0.1.7-rc.2')
  const fake = boot()
  apply(fake.ctx, {})
  expect(fake.routes.has(ANALYSIS_ROUTE)).toBe(false)
})

test('augments native observations with prepared Paseo edges and preserves their lease', async () => {
  const topology = mergeTopology([], {
    nodes: [
      { id: 'root', targetRef: { harness: 'dsh', nativeSessionId: 'native' }, session: {
        id: 'ext:paseo:root', createdAt: 0, updatedAt: 0, fidelity: 'full', cotFidelity: 'plaintext',
      } },
      { id: 'child', session: { id: 'ext:paseo:child', createdAt: 1, updatedAt: 1, fidelity: 'metadata-only', cotFidelity: 'none' } },
    ],
    edges: [{ parentId: 'root', childId: 'child', kind: 'spawn' }], projects: [], workspaces: [],
  }, [{ id: 'native', createdAt: 0 }])
  const prepare = vi.spyOn(ExternalCorpus.prototype, 'topology').mockResolvedValue(topology)
  const release = vi.fn()
  const fake = boot({ sessionQuery: {
    observeSession: async () => ({ events: [], revision: 'native', [Symbol.dispose]: release }),
  } })
  apply(fake.ctx, {})
  const value = await analysis(fake, { sessionId: 'native', parts: ['delegation'] })
  expect(value.parts.delegation?.branches).toMatchObject([{ childId: 'ext:paseo:child', source: 'paseo' }])
  expect(prepare).toHaveBeenCalledExactlyOnceWith(['native'])
  expect(release).toHaveBeenCalledOnce()
})

test('uses the resolved transcript for remote CoT and scopes an observed Paseo command result to its host', async () => {
  const codex = 'ext:codex@lab:worker'
  const alias = 'ext:paseo@lab:agent'
  const stub = 'ext:paseo@lab:stub'
  const child = 'ext:paseo@lab:reviewer'
  const fake = mount(async id => ({
    ...(id === stub ? {} : { header: { id: id === alias ? codex : id } }),
    events: [
      assistant(0),
      { type: 'tool/call', seq: 1, time: 1, data: { name: 'bash', callId: 'launch', arguments: { command: 'paseo run --json "Review"' } } },
      { type: 'tool/result', seq: 2, time: 2, data: {
        message: { toolCallId: 'launch', content: [{ type: 'text', text: '{"agentId":"reviewer","status":"completed"}' }] },
      } },
      catalog(3, child),
    ],
  }))
  for (const sessionId of [codex, alias]) {
    const value = await analysis(fake, { sessionId, parts: ['cot', 'delegation'] })
    expect(value.parts).toMatchObject({
      cot: { cotFidelity: 'summary' },
      delegation: { branchCount: 1, branches: [{ childId: child, callId: 'launch' }] },
    })
  }
  expect((await analysis(fake, { sessionId: stub, parts: ['cot'] })).parts.cot).toMatchObject({ cotFidelity: 'none' })
})

test('serves native DSH and on-disk Claude, Codex, Antigravity, and Paseo through the mounted plugin', async () => {
  const date = '2026-11-21T12:00:00.000Z'
  const time = Date.parse(date)
  const claudeId = '00000000-0000-4000-8000-000000000001'
  await mkdir('.tmp', { recursive: true })
  const root = await mkdtemp(resolve('.tmp', 'analysis-route-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  vi.stubEnv('DSH_HOME', join(root, 'dsh'))
  const put = async (path: string, ...rows: object[]) => {
    const file = join(root, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  }
  const codexPath = 'codex/sessions/2026/11/21/rollout-sample.jsonl'
  const mirror = 'dsh/storages/dsh-context/remote-paseo/lab'
  const codexRows = [
    { type: 'session_meta', timestamp: date, payload: { id: 'worker', timestamp: date } },
    { type: 'response_item', timestamp: date, payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Read the plan.' }] } },
  ]
  await Promise.all([
    put(`claude/project/${claudeId}.jsonl`, { type: 'assistant', timestamp: date, uuid: 'message', message: {
      role: 'assistant', content: [{ type: 'thinking', thinking: 'Review the source.' }, { type: 'text', text: 'Reviewed.' }],
    } }),
    put(codexPath, ...codexRows),
    put(`${mirror}/${codexPath}`, ...codexRows),
    put(`${mirror}/paseo/agents/worktree/worker.json`, {
      id: 'worker', createdAt: date, provider: 'codex', persistence: { sessionId: 'worker' },
    }),
    put('antigravity/planner/.system_generated/logs/transcript.jsonl', {
      step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: date, thinking: 'Read the code.', content: 'Reviewed.',
    }),
    put('paseo/agents/worktree/planner.json', {
      id: 'planner', createdAt: date, provider: 'antigravity', persistence: { sessionId: 'plugin:{"data":{"conversationId":"planner"}}' },
    }),
    put('paseo/agents/worktree/stub.json', {
      id: 'stub', createdAt: date, title: 'Metadata only', labels: { 'paseo.parent-agent-id': 'planner' },
    }),
  ])
  const release = vi.fn()
  const ensure = vi.spyOn(RemoteMirrorManager.prototype, 'ensureSessionSynced').mockResolvedValue(false)
  vi.spyOn(RemoteMirrorManager.prototype, 'syncAll').mockResolvedValue(undefined)
  const observeSession = vi.fn(async () => ({ events: [assistant(0, time)], revision: 'native', [Symbol.dispose]: release }))
  const fake = boot({ sessionQuery: { observeSession, listSessions: async () => [] } })
  apply(fake.ctx, {
    externalClaudeDir: join(root, 'claude'), externalCodexDir: join(root, 'codex'),
    externalAntigravityDir: join(root, 'antigravity'), externalPaseoDir: join(root, 'paseo'),
    externalPaseoRemotes: 'lab=user@lab.test',
  })
  for (const [sessionId, cotFidelity] of [
    ['native', 'plaintext'], [`ext:claude:${claudeId}`, 'plaintext'], ['ext:codex:worker', 'summary'],
    ['ext:antigravity:planner', 'plaintext'], ['ext:paseo:stub', 'none'],
    ['ext:codex@lab:worker', 'summary'], ['ext:paseo@lab:worker', 'summary'],
  ]) {
    const result = await analysis(fake, { sessionId, parts: ['cot'] })
    expect(result).toMatchObject({ version: ANALYSIS_VERSION, sessionId, revision: expect.any(String), parts: { cot: { cotFidelity } } })
  }
  const family = await analysis(fake, { sessionId: 'ext:antigravity:planner', parts: ['delegation'] })
  expect(family.parts.delegation).toMatchObject({ branches: [{ source: 'paseo', childId: 'ext:paseo:stub', label: 'Metadata only' }] })
  expect(observeSession).toHaveBeenCalledExactlyOnceWith('native', { projectionMode: 'none' })
  expect(ensure).not.toHaveBeenCalled()
  expect(release).toHaveBeenCalledOnce()
})
