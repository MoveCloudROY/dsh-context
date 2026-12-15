import { Context } from '@deepseek-ai/cordis'
import { describe, expect, test, vi } from 'vitest'
import { watchAgentIntegration } from '../../src/host/agent'
import { Config } from '../../src/host/config'
import { watchOverviewRoute } from '../../src/host/overview'
import type { HostRow, HostSession } from '../../src/host/overviewCorpus'
import { pinnedSourceOf } from '../../src/host/toolSources'
import { fakeCtx, OPEN_GATE, postJson } from './helpers/ctx'
import { fakeBackfill, fakeCost, fakeState, usageOf } from './helpers/overview'

const names = ['context_list_sessions', 'context_diagnose_session', 'context_inspect_evidence']

function options(ctx: Context) {
  return {
    ctx,
    coldReads: OPEN_GATE,
    prepare: () => Promise.resolve(undefined),
    observe: () => undefined,
    shadow: { stateOf: () => Promise.resolve(null) },
    coldStates: { touch() {}, stateOf: () => Promise.resolve(null) },
    gate: { stateOf: () => undefined },
    resolve: () => undefined,
    pricing: fakeCost(true),
    queryRows: () => Promise.resolve([]),
  }
}

function registry() {
  const dispose = vi.fn<(name: string) => void>()
  const register = vi.fn((definition: { name: string }) => () => { dispose(definition.name) })
  return { register, dispose }
}

async function boot(config: Config, tools?: object, skills?: object) {
  const ctx = new Context()
  if (tools !== undefined) ctx.provide('tools', tools)
  if (skills !== undefined) ctx.provide('skills', skills)
  const fiber = await ctx.plugin((inner: Context) => { watchAgentIntegration(inner, config, options(inner)) })
  return {
    ctx,
    fiber,
    update() {
      const target = Object.create(fiber.ctx) as Context
      Object.defineProperty(target, Context.filter, { value: (owner: Context) => owner.fiber === fiber })
      ;(fiber.ctx.emit as (...args: unknown[]) => void)(target, 'loader/volatile-update', [['agentTools']])
    },
  }
}

describe('agent integration', () => {
  test('defaults off and hot-mounts all registrations for the plugin fiber’s volatile update', async () => {
    const schema = Config({}) as unknown as { agentTools: { get(): string } }
    expect(schema.agentTools.get()).toBe('off')
    const tools = registry()
    const skills = registry()
    const field = {
      value: 'off',
      get() { return this.value },
    }
    const { fiber, update } = await boot({ agentTools: field as unknown as Config['agentTools'] }, tools, skills)
    expect(tools.register).not.toHaveBeenCalled()
    expect(skills.register).not.toHaveBeenCalled()
    field.value = 'on'
    update()
    update()
    expect(tools.register.mock.calls.map(([tool]) => tool.name)).toEqual(names)
    expect(tools.register.mock.calls.every(args => args.length === 1)).toBe(true)
    expect(skills.register).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      name: 'dsh-context-diagnose', source: 'runtime', invocation: { modelInvocable: true, userInvocable: true },
    }))
    for (const name of names) expect(pinnedSourceOf(name)).toBe('dsh-context')
    field.value = 'off'
    update()
    update()
    expect(tools.dispose.mock.calls.flat()).toEqual(names)
    expect(skills.dispose).toHaveBeenCalledExactlyOnceWith('dsh-context-diagnose')
    field.value = 'on'
    update()
    await fiber.dispose()
    expect(tools.dispose.mock.calls.flat()).toEqual([...names, ...names])
    expect(skills.dispose).toHaveBeenCalledTimes(2)
  })

  test('mounts late services independently and removes their registrations when unloaded', async () => {
    const tools = registry()
    const skills = registry()
    const { ctx, fiber, update } = await boot({ agentTools: 'on' })
    const removeTools = ctx.provide('tools', tools)
    await vi.waitFor(() => { expect(tools.register).toHaveBeenCalledTimes(3) })
    expect(skills.register).not.toHaveBeenCalled()
    const removeSkills = ctx.provide('skills', skills)
    await vi.waitFor(() => { expect(skills.register).toHaveBeenCalledTimes(1) })
    removeTools()
    await vi.waitFor(() => { expect(tools.dispose).toHaveBeenCalledTimes(3) })
    update()
    expect(skills.dispose).not.toHaveBeenCalled()
    removeSkills()
    await vi.waitFor(() => { expect(skills.dispose).toHaveBeenCalledTimes(1) })
    ctx.provide('tools', tools)
    await vi.waitFor(() => { expect(tools.register).toHaveBeenCalledTimes(6) })
    await fiber.dispose()
    expect(tools.dispose).toHaveBeenCalledTimes(6)
    expect(skills.dispose).toHaveBeenCalledTimes(1)
  })

  test('contains registration and cleanup failures and tolerates a missing register method', async () => {
    const skills = registry()
    const bad = await boot({ agentTools: 'on' }, {}, skills)
    await bad.fiber.dispose()
    const broken = vi.fn(() => { throw new Error('cleanup failed') })
    const register = vi.fn((definition: { name: string }) => {
      if (definition.name === names[0]) throw new Error('name conflict')
      if (definition.name === names[1]) return broken
      return undefined
    })
    const { fiber } = await boot({ agentTools: 'on' }, { register })
    expect(register.mock.calls.map(([tool]) => tool.name)).toEqual(names)
    await fiber.dispose()
    expect(broken).toHaveBeenCalledOnce()
    const unset = await boot({}, { register })
    expect(register).toHaveBeenCalledTimes(3)
    await unset.fiber.dispose()
  })
})

const query = { range: 'all', source: 'all', coverage: 'all' } as const

function latch() {
  let release = () => {}
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release: () => { release() } }
}

function overviewRow(session: HostSession, totals: Partial<HostRow['totals']> = {}, family = [session]): HostRow {
  return {
    session,
    archived: session.source !== undefined,
    running: false,
    activity: null,
    family,
    totals: { usage: null, tokens: 0, turns: 0, calls: 0, toolCalls: 0, toolsMs: 0, wallMs: 0, ...totals },
  }
}

function overviewHarness(
  rows: HostRow[],
  listSessions: () => Promise<unknown> = () => Promise.resolve([]),
  beforeBuild: () => Promise<unknown> = () => Promise.resolve(),
  connected = true,
) {
  const state = fakeState()
  const services = {
    ...(connected ? { connection: { fetch: { register: () => () => {} } } } : {}),
    sessionQuery: { listSessions },
    sessions: {},
    sessionProjectionCache: {},
    sessionProjections: {},
  }
  const fake = fakeCtx(services)
  const builds = vi.fn(async () => {
    await beforeBuild()
    return { rows, reusableSessions: new Map(), incomplete: 0, rebuilt: 0, rebuiltIds: [] }
  })
  const overview = watchOverviewRoute(fake.ctx, fakeCost(() => state.costReady), fakeBackfill(state), { buildRows: builds })
  return { fake, overview, builds, state }
}

describe('overview agent discovery', () => {
  test('shares the corpus with overview, supports headless loading, and maps native and remote rows without undefined fields', async () => {
    const native: HostSession = {
      id: 'native', title: '', blank: false, updatedAt: Date.now(), activity: null, timeline: null, signature: '',
    }
    const remote: HostSession = {
      ...native,
      id: 'ext:codex:remote',
      title: 'Audit',
      cwd: '/mirror',
      source: 'codex',
      hostId: 'remote',
      hostLabel: 'Builder',
      updatedAt: 1,
      timeline: {
        current: null,
        total: 500,
        turns: 2,
        steps: 3,
        contextWindow: 1000,
        timing: { wallMs: 40, ttftMs: 0, genMs: 0, calls: 0, toolsMs: 0, toolCalls: 0, tools: {} },
      },
    }
    const records = [
      overviewRow(native),
      overviewRow(remote, { turns: 2, tokens: 500, usage: usageOf(500) }, [remote, { ...remote, id: 'ext:codex:child' }]),
      overviewRow({
        ...remote,
        id: 'ext:codex:idle',
        updatedAt: 2,
        timeline: { ...remote.timeline!, timing: { ...remote.timeline!.timing!, idleMs: 10 } },
      }),
    ]
    const { fake, overview, builds, state } = overviewHarness(records)
    await overview.warm()
    const all = await overview.listCandidates(query)
    expect(builds).toHaveBeenCalledOnce()
    expect(all?.[0]).toEqual({
      sessionId: 'native', source: 'dsh', steps: 0, turns: 0, totalTokens: 0, updatedAt: native.updatedAt, archived: false, hasFleet: false,
    })
    expect(all?.[1]).toEqual({
      sessionId: remote.id,
      title: 'Audit',
      source: 'codex',
      hostId: 'remote',
      hostLabel: 'Builder',
      cwd: '/mirror',
      steps: 3,
      turns: 2,
      totalTokens: 500,
      currentTokens: 500,
      contextWindow: 1000,
      costUsd: 0.0005,
      activeMs: 40,
      updatedAt: 1,
      archived: true,
      hasFleet: true,
    })
    expect(all?.[2]?.activeMs).toBe(30)
    const recent = await overview.listCandidates({ ...query, range: 'today', coverage: 'active', source: 'dsh' })
    expect(recent?.map(row => row.sessionId)).toEqual(['native'])
    state.costReady = false
    const external = await overview.listCandidates({ ...query, source: 'codex' })
    expect(external?.map(row => row.sessionId)).toEqual([remote.id, 'ext:codex:idle'])
    expect(external?.[0]).not.toHaveProperty('costUsd')
    expect(await postJson(fake.captured, '/api/dsh-context/overview', { part: 'page' })).toMatchObject({ ok: true })
    expect(builds).toHaveBeenCalledOnce()
    fake.dispose()
    expect(await overview.listCandidates(query)).toBeNull()
    const headless = overviewHarness(records, undefined, undefined, false)
    expect(await headless.overview.listCandidates(query)).toHaveLength(3)
    headless.fake.dispose()
  })

  test('honors cancellation before the scan, after the scan, while queued, and during materialization', async () => {
    const scan = latch()
    const materialize = latch()
    const started = latch()
    const list = vi.fn(() => scan.promise.then(() => []))
    const { fake, overview, builds } = overviewHarness([], list, () => {
      started.release()
      return materialize.promise
    })
    expect(await overview.listCandidates({ ...query, signal: AbortSignal.abort() })).toBeNull()
    expect(list).not.toHaveBeenCalled()
    const scanning = new AbortController()
    const scanRead = overview.listCandidates({ ...query, signal: scanning.signal })
    scanning.abort()
    scan.release()
    expect(await scanRead).toBeNull()
    expect(builds).not.toHaveBeenCalled()
    const active = new AbortController()
    const queued = new AbortController()
    const first = overview.listCandidates({ ...query, signal: active.signal })
    await started.promise
    const second = overview.listCandidates({ ...query, signal: queued.signal })
    await Promise.resolve()
    await Promise.resolve()
    queued.abort()
    active.abort()
    materialize.release()
    expect(await first).toBeNull()
    expect(await second).toBeNull()
    expect(builds).toHaveBeenCalledOnce()
    fake.dispose()
  })

  test('waits for the overview corpus to become complete before returning a ranked scope', async () => {
    const { fake, overview, builds, state } = overviewHarness([])
    builds.mockResolvedValueOnce({ rows: [], reusableSessions: new Map(), incomplete: 1, rebuilt: 0, rebuiltIds: [] })
    expect(await overview.listCandidates(query)).toBeNull()
    state.coverage.complete = false
    expect(await overview.listCandidates(query)).toBeNull()
    state.coverage.complete = true
    expect(await overview.listCandidates(query)).toEqual([])
    fake.dispose()
  })
})
