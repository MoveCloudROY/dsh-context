import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { PRICE_BOOK_FILE, PRICE_BOOK_FORMAT } from '../../src/host/catalog'
import * as coldRead from '../../src/host/coldRead'
import type { Config } from '../../src/host/config'
import { resolveBounds } from '../../src/host/config'
import * as externalCache from '../../src/host/external/cache'
import { ExternalCorpus } from '../../src/host/external/corpus'
import { ExternalRegistry } from '../../src/host/external/registry'
import { appendDelegations, mergeTopology } from '../../src/host/external/topology'
import type {
  CanonicalEvent,
  DiscoveredExternalSession,
  HarnessAdapter,
  OrchestratorAdapter,
  OrchestratorNode,
  OrchestratorSnapshot,
} from '../../src/host/external/types'
import { FLEET_ROUTE } from '../../src/host/fleet'
import { apply } from '../../src/host/index'
import { OVERVIEW_ROUTE, watchOverviewRoute } from '../../src/host/overview'
import { overviewFoldVersions } from '../../src/host/overviewCache'
import { formatExternalSessionId, type ExternalSessionMeta, type HarnessKind } from '../../src/shared/external'
import type { OverviewValue } from '../../src/shared/types'
import { connectionOf, fakeCtx, OPEN_GATE, postJson, SKIP_GATE, type FakeCtx } from './helpers/ctx'
import { dayOf, fakeBackfill, fakeCost, fakeState, recordOf, timelineOf, usageOf, WIDE_RANGE } from './helpers/overview'

const DATE = '2026-11-21T12:00:00.000Z'
const START = Date.parse(DATE)
const DAY = '2026-11-21'
const EMPTY = { nodes: [], edges: [], workspaces: [], projects: [] }
const cleanup: (() => void)[] = []
let root: string

beforeEach(async () => {
  await mkdir('.tmp', { recursive: true })
  root = await mkdtemp(resolve('.tmp', 'external-overview-'))
  vi.stubEnv('DSH_HOME', join(root, 'dsh'))
})

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) dispose()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await rm(root, { force: true, recursive: true })
})

function refOf(harness: Exclude<HarnessKind, 'dsh'> | 'paseo', id: string, extra: Partial<ExternalSessionMeta> = {}): DiscoveredExternalSession {
  return {
    ref: join(root, harness, id),
    meta: {
      id: formatExternalSessionId(harness, id),
      createdAt: START,
      updatedAt: START + 10_000,
      fidelity: 'full',
      cotFidelity: 'plaintext',
      ...extra,
    },
  }
}

function eventsOf(inputTokens: number): CanonicalEvent[] {
  return [
    { seq: 0, timestamp: START, type: 'request/header', data: { header: { config: { model: 'model', provider: 'test' } } } },
    {
      seq: 1, timestamp: START + 1_000, type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Done' }] }, usage: { inputTokens, outputTokens: 1 }, turn: 1, step: 0 },
    },
    { seq: 2, timestamp: START + 2_000, type: 'external/note', data: null, ignorable: true },
  ]
}

function adapterOf(harness: HarnessAdapter['harness'], sessions: readonly DiscoveredExternalSession[], tokens = 10) {
  return {
    harness,
    version: 1,
    discover: vi.fn<HarnessAdapter['discover']>().mockResolvedValue(sessions),
    stat: vi.fn<HarnessAdapter['stat']>().mockResolvedValue({ revision: '1' }),
    readEvents: vi.fn<HarnessAdapter['readEvents']>().mockResolvedValue({ revision: '1', events: eventsOf(tokens) }),
    readContent: vi.fn<HarnessAdapter['readContent']>().mockResolvedValue(null),
  } satisfies HarnessAdapter
}

function paseoOf(snapshot: OrchestratorSnapshot) {
  return {
    orchestrator: 'paseo', version: 1, discoverTopology: vi.fn<OrchestratorAdapter['discoverTopology']>().mockResolvedValue(snapshot),
  } satisfies OrchestratorAdapter
}

function nodeOf(id: string, fields: Partial<Omit<OrchestratorNode, 'id' | 'session'>> = {}, meta: Partial<ExternalSessionMeta> = {}): OrchestratorNode {
  return { id, session: refOf('paseo', id, meta).meta, ...fields }
}

function registryOf(config: Config, adapters: readonly (HarnessAdapter | OrchestratorAdapter)[]) {
  const registry = new ExternalRegistry(config)
  for (const adapter of adapters) registry.register(adapter)
  cleanup.push(() => { registry.dispose() })
  return registry
}

function corpusOf(registry: ExternalRegistry, config: Config = {}, queryOf = () => undefined as { listSessions(): Promise<unknown> } | undefined) {
  const corpus = new ExternalCorpus(registry, OPEN_GATE, config, queryOf)
  registry.setTopology(ids => corpus.topology(ids))
  cleanup.push(() => { corpus.dispose() })
  return corpus
}

async function put(file: string, data: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, data)
}

async function post(fake: FakeCtx, path: string, body: unknown): Promise<Record<string, unknown>> {
  const route = fake.routes.get(path)
  assert.ok(route?.fetch)
  return await postJson(route, path, body)
}

async function overview(fake: FakeCtx, part: string, scope: Record<string, unknown> = {}, revision?: string): Promise<OverviewValue> {
  const response = await post(fake, OVERVIEW_ROUTE, { part, scope: { range: WIDE_RANGE, ...scope }, revision })
  expect(response.ok).toBe(true)
  return response.value as OverviewValue
}

function untilPending(corpus: ExternalCorpus, pending = 0, timeout = 1000) {
  return vi.waitFor(async () => {
    const result = await corpus.read()
    expect(result?.pending).toBe(pending)
    return result
  }, { timeout })
}

function cacheDirectory(): string {
  return join(root, 'dsh', 'storages', 'dsh-context', 'external-cache')
}

test('serves on-disk Antigravity and Codex usage once through a Paseo family and keeps a missing child reachable', async () => {
  const antigravity = join(root, 'antigravity')
  const codex = join(root, 'codex')
  const paseo = join(root, 'paseo')
  const paths = [
    join(antigravity, 'planner', '.system_generated', 'logs', 'transcript.jsonl'),
    join(codex, 'sessions', '2026', '11', '21', 'rollout-sample.jsonl'),
  ]
  await put(paths[0], [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: DATE, content: 'Plan' },
    {
      step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: DATE,
      content: 'Plan finished', model: 'gemini-4-neon-high', input_tokens: 12, output_tokens: 3,
      tool_calls: [{ name: 'read_file', args: { Path: '/source/repo/README.md' } }],
    },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: DATE, content: 'Read output' },
  ].map(value => JSON.stringify(value)).join('\n') + '\n')
  const codexRow = (type: string, payload: unknown) => JSON.stringify({ timestamp: DATE, type, payload })
  await put(paths[1], [
    codexRow('session_meta', { id: 'worker', timestamp: DATE, cwd: '/worktrees/worker' }),
    codexRow('turn_context', { model: 'gpt-6' }),
    codexRow('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Implement' }] }),
    codexRow('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Implemented' }] }),
    codexRow('event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens: 20, output_tokens: 2 } } }),
    codexRow('response_item', { type: 'function_call', name: 'exec_command', call_id: 'call', arguments: '{"cmd":"pwd"}' }),
    codexRow('response_item', { type: 'function_call_output', call_id: 'call', output: '/worktrees/worker' }),
  ].join('\n'))
  const agent = (id: string, fields: Record<string, unknown>) =>
    put(join(paseo, 'agents', 'worktree', `${id}.json`), JSON.stringify({ id, createdAt: DATE, ...fields }))
  await Promise.all([
    agent('parent', {
      provider: 'antigravity', title: 'Plan changes', workspaceId: 'workspace',
      persistence: { sessionId: 'plugin:{"data":{"conversationId":"planner"}}' },
    }),
    agent('worker-agent', {
      provider: 'codex', title: 'Implementation', config: { model: 'gpt-6' },
      labels: { 'paseo.parent-agent-id': 'parent' }, persistence: { sessionId: 'worker' },
    }),
    agent('lost', {
      provider: 'codex', title: 'Lost transcript', labels: { 'paseo.parent-agent-id': 'worker-agent' },
      persistence: { sessionId: 'missing' },
    }),
    put(join(paseo, 'projects', 'workspaces.json'), JSON.stringify([
      { workspaceId: 'workspace', projectId: 'project', cwd: '/worktrees/plan', mainRepoRoot: '/source/repo' },
    ])),
  ])
  await put(join(root, 'dsh', 'storages', 'dsh-context', PRICE_BOOK_FILE), JSON.stringify({
    format: PRICE_BOOK_FORMAT,
    fetchedAt: Date.now(),
    source: {
      google: { models: { 'gemini-4-neon-high': { cost: { input: 3, output: 5 } } } },
      openai: { models: { 'gpt-6': { cost: { input: 1, output: 2 } } } },
    },
  }))
  const projections = { register: vi.fn(), snapshot: vi.fn() }
  const query = { listSessions: vi.fn(() => Promise.resolve([])), observeSession: vi.fn(() => Promise.resolve(null)) }
  const forbidden = vi.fn(() => { throw new Error('native storage') })
  const fake = fakeCtx({
    connection: connectionOf(), sessions: { get: () => undefined }, sessionQuery: query, sessionProjections: projections,
    sessionProjectionCache: { cachedSnapshot: forbidden }, sessionPersistence: { open: forbidden },
  }, { sessionProjections: projections })
  cleanup.push(fake.dispose)
  Object.assign(fake.ctx, { fiber: { name: 'dsh-context' } })
  apply(fake.ctx, { externalAntigravityDir: antigravity, externalCodexDir: codex, externalPaseoDir: paseo, externalClaudeDir: join(root, 'claude') })

  const parentId = 'ext:antigravity:planner'
  const childId = 'ext:codex:worker'
  const first = await vi.waitFor(async () => {
    const result = await overview(fake, 'page')
    expect(result).toMatchObject({ page: { items: [{ tokens: 37 }] } })
    return result
  })
  expect(first).toMatchObject({
    page: { total: 1, items: [{ id: parentId, title: 'Plan changes', source: 'antigravity', orchestrator: 'paseo', tokens: 37 }] },
  })
  expect(await overview(fake, 'page', { source: 'paseo' })).toMatchObject({
    page: { total: 1, groups: [{ key: 'repo', count: 1 }] },
  })
  for (const [source, tokens, model, tool, micros] of [
    ['antigravity', 15, 'gemini-4-neon-high', 'read', 51],
    ['codex', 22, 'gpt-6', 'bash', 24],
  ] as const) {
    const costUsd = expect.closeTo(micros / 1_000_000, 10) as unknown
    expect(await overview(fake, 'summary', { source })).toMatchObject({
      summary: { sessions: 1, sessionsTotal: 1, tokens, costUsd, sourceCounts: { antigravity: 1, codex: 1, paseo: 1 } },
    })
    expect(await overview(fake, 'page', { source })).toMatchObject({
      page: { total: 1, items: [{ id: parentId, tokens, model, costUsd }] },
    })
    expect(await overview(fake, 'days', { source })).toMatchObject({ days: [{ tokens, sessions: 1, costUsd }] })
    expect(await overview(fake, 'projects', { source })).toMatchObject({ projects: [{ key: 'repo', tokens, sessions: 1 }] })
    const result = await post(fake, OVERVIEW_ROUTE, { part: 'tally', tally: 'tools', scope: { range: WIDE_RANGE, source } })
    expect(result).toMatchObject({ value: { tally: { stats: [{ name: tool, n: 1, sessions: 1 }] } } })
  }
  expect(await post(fake, FLEET_ROUTE, { sessionId: parentId, summary: true })).toMatchObject({
    value: {
      members: [{ id: childId, name: 'Implementation', mode: 'external' }],
      familySize: 3,
      family: [{ id: parentId }, { id: childId, parentId }, { id: 'ext:paseo:lost', parentId: childId, fidelity: 'metadata-only' }],
    },
  })
  expect(await post(fake, FLEET_ROUTE, { sessionId: childId, summary: true })).toMatchObject({
    value: { members: [{ id: 'ext:paseo:lost', name: 'Lost transcript' }] },
  })
  expect(await post(fake, FLEET_ROUTE, { batch: { ids: ['ext:paseo:lost', 'ext:paseo:parent'] } })).toMatchObject({
    value: { rows: { 'ext:paseo:lost': { messages: [] } }, missing: ['ext:paseo:parent'] },
  })
  expect(await post(fake, FLEET_ROUTE, { sessionId: 'native' })).toEqual({ ok: true, value: null })
  expect(forbidden).not.toHaveBeenCalled()
  expect(await readdir(join(root, 'dsh'))).toEqual(['storages'])
  await vi.waitFor(async () => { expect(await readdir(cacheDirectory())).toHaveLength(2) })
})

test('serves all source filters, counts, scoped days and projects and restores the native wire when disabled', async () => {
  const codex = refOf('codex', 'worker', { cwd: '/worktree', title: 'Transcript title', cotFidelity: 'summary' })
  const claude = refOf('claude', 'other', { cwd: '/elsewhere' })
  const orphan = refOf('claude', 'orphan', { parentSession: 'removed', origin: 'subagent', title: 'Orphan' })
  const snapshot: OrchestratorSnapshot = {
    ...EMPTY,
    nodes: [
      nodeOf('linked', { targetRef: { harness: 'codex', nativeSessionId: 'worker' }, workspaceId: 'worktree' }, { title: 'Paseo title' }),
      nodeOf('stub', {}, { updatedAt: START + 50, title: 'Stub' }),
      nodeOf('native-node', { targetRef: { harness: 'dsh', nativeSessionId: 'native' } }, { title: 'Native from Paseo' }),
    ],
    projects: [{ id: 'p', root: '/workspace/fallback' }],
    workspaces: [{ id: 'worktree', projectId: 'p', cwd: '/worktree' }],
  }
  const config: Config = { externalSources: 'on' }
  const claudeAdapter = adapterOf('claude', [claude, orphan])
  const registry = registryOf(config, [adapterOf('codex', [codex]), claudeAdapter, paseoOf(snapshot)])
  const records = [recordOf('native', { live: true, cwd: '/native', createdAt: START })]
  const query = { listSessions: () => Promise.resolve(records) }
  const corpus = corpusOf(registry, config, () => query)
  assert.ok(corpus)
  const fake = fakeCtx({
    connection: connectionOf(), sessionQuery: query, sessions: { get: () => ({ seq: 2 }) },
    sessionProjectionCache: {}, sessionProjections: {
      snapshot: () => ({
        asOfSeq: 1,
        values: {
          contextTimeline: timelineOf({ total: 2 }),
          contextActivity: { days: { [DAY]: dayOf(2, 1, { cost: usageOf(2) }) } },
          sessionListMetadata: { lastPromptAt: START },
        },
      }),
    },
  })
  cleanup.push(fake.dispose)
  watchOverviewRoute(fake.ctx, fakeCost(true), fakeBackfill(fakeState()), { external: corpus })
  await untilPending(corpus)
  const all = await overview(fake, 'summary')
  expect(all).toMatchObject({
    summary: { sessions: 5, sessionsTotal: 5, tokens: 35, sourceAllCount: 5, sourceCounts: { dsh: 1, claude: 2, codex: 1, paseo: 3 } },
  })
  assert.ok('summary' in all)
  expect(all.summary.costUsd).toBeCloseTo(38 / 1_000_000, 10)
  expect(await overview(fake, 'summary', {}, all.revision)).toEqual({ revision: all.revision, unchanged: true })
  expect(await overview(fake, 'summary', { source: 'codex' }, all.revision)).toMatchObject({
    summary: { sessions: 1, sessionsTotal: 1, tokens: 11, sourceAllCount: 5, sourceCounts: { dsh: 1, claude: 2, codex: 1, paseo: 3 } },
  })
  expect(await overview(fake, 'summary', { source: 'all', query: 'orphan' })).toMatchObject({
    summary: { sessions: 1, sourceCounts: { claude: 1 } },
  })
  expect(await overview(fake, 'summary', { source: 42 })).toEqual(all)
  expect(await overview(fake, 'days', { source: 'antigravity' })).toMatchObject({ days: [] })
  expect(await overview(fake, 'days', { source: 'codex' })).toMatchObject({ days: [{ key: DAY, tokens: 11, sessions: 1 }] })
  expect(await overview(fake, 'projects', { source: 'paseo' })).toMatchObject({ projects: expect.arrayContaining([{ key: 'fallback', tokens: 11, sessions: 1 }]) })
  expect(await overview(fake, 'page', { source: 'codex' })).toMatchObject({ page: { items: [{
    id: 'ext:codex:worker', title: 'Transcript title', group: 'fallback', cwd: '/worktree', cotFidelity: 'summary',
  }] } })
  expect(await overview(fake, 'page', { source: 'dsh' })).toMatchObject({ page: { items: [{ title: 'Native from Paseo', orchestrator: 'paseo' }] } })
  expect(await overview(fake, 'page', { source: 'paseo' })).toMatchObject({
    page: { items: expect.arrayContaining([expect.objectContaining({
      id: 'ext:paseo:stub', source: 'paseo', fidelity: 'metadata-only', cotFidelity: 'none',
    })]) },
  })
  config.externalClaudeDir = '/new-root'
  claudeAdapter.readEvents.mockResolvedValueOnce(null)
  await untilPending(corpus, 1)
  expect(await overview(fake, 'summary', {}, all.revision)).toMatchObject({
    summary: { sessions: 5, tokens: 24, coverage: { complete: false, total: 4, covered: 3, remaining: 1 } },
  })
  config.externalClaudeDir = '/final-root'
  await untilPending(corpus)
  expect(await overview(fake, 'summary')).toMatchObject({
    summary: { sessions: 5, tokens: 35, coverage: { complete: true, total: 4, covered: 4, remaining: 0 } },
  })
  config.externalSources = 'off'
  const disabled = await overview(fake, 'summary', { source: 'claude', host: 'stale-remote' })
  expect(disabled).toMatchObject({ summary: { sessions: 1, tokens: 2 } })
  expect(disabled).not.toHaveProperty('summary.sourceCounts')
  expect(disabled).not.toHaveProperty('summary.hostCounts')
  expect(await overview(fake, 'page', { host: 'stale-remote' })).toMatchObject({ page: { items: [{ id: 'native', title: 'native' }] } })
})

test('reuses disk folds, validates the full cache key and prunes deleted sessions', async () => {
  const codex = refOf('codex', 'worker')
  const claude = refOf('claude', 'worker')
  const first = adapterOf('codex', [codex])
  const second = adapterOf('claude', [claude])
  second.readEvents.mockResolvedValue({ revision: '1', events: [
    ...eventsOf(10),
    { seq: 3, timestamp: START + 3_000, type: 'request/header', data: { header: { tools: [] } } },
    { seq: 4, timestamp: START + 4_000, type: 'system/message', surfaceOp: 'append', data: { message: { content: [] } } },
  ] })
  const config: Config = { externalCodexDir: '/first' }
  const registry = registryOf(config, [first, second])
  const corpus = corpusOf(registry, config)
  const [initial, concurrent] = await Promise.all([corpus.read(), corpus.read()])
  expect(concurrent).toBe(initial)
  expect(initial?.sessions).toHaveLength(2)
  expect(first.discover).toHaveBeenCalledTimes(1)
  expect(initial?.pending).toBe(2)
  expect(first.readEvents).not.toHaveBeenCalled()
  const settled = await untilPending(corpus)
  expect(first.readEvents).toHaveBeenCalledTimes(1)
  expect(second.readEvents).toHaveBeenCalledTimes(1)

  const files = await vi.waitFor(async () => {
    const names = await readdir(cacheDirectory())
    expect(names).toEqual(['shard-08.v1.json', 'shard-39.v1.json'])
    return names
  })
  const saved = await Promise.all(files.map(async file => JSON.parse(await readFile(join(cacheDirectory(), file), 'utf8')) as unknown))
  expect(saved).toEqual(expect.arrayContaining([
    expect.objectContaining({ 'ext:codex:worker': expect.objectContaining({
      key: expect.any(String),
      materialization: expect.objectContaining({ values: expect.objectContaining({
        contextTimeline: expect.objectContaining({ unrecorded: ['system', 'tools'] }),
      }) }),
    }) }),
    expect.objectContaining({ 'ext:claude:worker': expect.objectContaining({ key: expect.any(String) }) }),
  ]))
  corpus.dispose()
  const restart = corpusOf(registry, config)
  const warmed = await restart.read()
  expect(warmed?.revision).toEqual(settled?.revision)
  const heads = new Map(warmed?.sessions.map(session => [session.id, session.materialization?.values.contextTimeline]))
  expect(heads.get(codex.meta.id)).toMatchObject({ unrecorded: ['system', 'tools'] })
  expect(heads.get(claude.meta.id)).toMatchObject({ current: { system: 0, tools: 0 } })
  expect(heads.get(claude.meta.id)).not.toHaveProperty('unrecorded')
  expect(first.readEvents).toHaveBeenCalledTimes(1)
  expect(second.readEvents).toHaveBeenCalledTimes(1)

  config.externalCodexDir = '/second'
  second.discover.mockRejectedValueOnce(new Error('unavailable'))
  const partial = await untilPending(restart)
  expect(partial?.sessions.map(session => session.id)).toEqual([codex.meta.id])
  expect(partial?.complete).toBe(false)
  expect(first.readEvents).toHaveBeenCalledTimes(2)
  expect(await readdir(cacheDirectory())).toEqual(files)

  first.version = 2
  registry.register(first)
  second.discover.mockResolvedValue([])
  const changed = await untilPending(restart)
  expect(changed?.sessions).toHaveLength(1)
  expect(first.readEvents).toHaveBeenCalledTimes(3)
  await vi.waitFor(async () => {
    expect(await readdir(cacheDirectory())).toEqual(['shard-39.v1.json'])
  })

  config.maxKeptTurns = 20
  const newBounds = corpusOf(registry, config)
  first.stat.mockResolvedValue({ revision: '2' })
  first.readEvents.mockResolvedValue({ revision: '3', events: eventsOf(30) })
  const newer = await untilPending(newBounds)
  expect(newer?.sessions[0].activity?.days[DAY].tokens).toBe(31)
  expect(first.readEvents).toHaveBeenCalledTimes(4)
  await vi.waitFor(async () => {
    const [file] = await readdir(cacheDirectory())
    const raw = await readFile(join(cacheDirectory(), file), 'utf8')
    expect(raw).toContain(newer?.sessions[0].signature)
  })
  newBounds.dispose()
  first.stat.mockResolvedValue({ revision: '3' })
  const revisionMatched = corpusOf(registry, config)
  expect((await revisionMatched.read())?.revision).toEqual(newer?.revision)
  expect(first.readEvents).toHaveBeenCalledTimes(4)
})

test('projects canonical topology edges, rejects cycles, and deduplicates owned catalog events', async () => {
  const worker = refOf('codex', 'worker', { origin: 'subagent', parentSession: 'native' })
  const invalid = refOf('paseo', 'not-a-harness')
  const nodes = [
    nodeOf('root', { targetRef: { harness: 'dsh', nativeSessionId: 'native' } }),
    nodeOf('worker', { targetRef: { harness: 'codex', nativeSessionId: 'worker' }, provider: 'codex', model: 'gpt-6' }),
    nodeOf('alias', { targetRef: { harness: 'codex', nativeSessionId: 'worker' } }),
    nodeOf('unknown', {}, { title: 'Unknown provider' }),
    nodeOf('orphaned'),
  ]
  const snapshot: OrchestratorSnapshot = {
    ...EMPTY,
    nodes,
    edges: [
      { parentId: 'unknown', childId: 'worker', kind: 'spawn' },
      { parentId: 'alias', childId: 'root', kind: 'spawn' },
      { parentId: 'root', childId: 'worker', kind: 'spawn', dispatchedAt: START + 1_000 },
      { parentId: 'root', childId: 'alias', kind: 'spawn' },
      { parentId: 'root', childId: 'unknown', kind: 'spawn' },
      { parentId: 'missing', childId: 'orphaned', kind: 'spawn' },
      { parentId: 'root', childId: 'missing', kind: 'spawn' },
    ],
  }
  const topology = mergeTopology([worker, invalid], snapshot, [
    { id: 'native', createdAt: START - 1 },
    { id: 'native-child', createdAt: START, parentSession: 'native', origin: 'subagent' },
    { id: 'native-side', createdAt: START, parentSession: 'native' },
  ])
  const family = topology.familyOf(worker.meta.id)
  expect(family).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'native', orchestrator: 'paseo' }),
    expect.objectContaining({ id: worker.meta.id, parentId: 'native' }),
    expect.objectContaining({ id: 'native-child', parentId: 'native' }),
    expect.objectContaining({ id: 'ext:paseo:unknown', parentId: 'native', fidelity: 'metadata-only' }),
  ]))
  expect(family).toHaveLength(4)
  expect(topology.familyOf('native-side')).toBeUndefined()
  expect(topology.stubs.size).toBe(2)
  expect(topology.overlays.get(worker.meta.id)).toMatchObject({ parentSession: 'native' })
  expect(topology.overlays.get('native')).not.toHaveProperty('parentSession')
  const delegations = topology.delegationsOf('native')
  expect(delegations).toMatchObject([
    { childId: worker.meta.id, childCreatedAt: START, dispatchedAt: START + 1_000, provider: 'codex', model: 'gpt-6', label: 'worker' },
    { childId: 'ext:paseo:unknown', name: 'Unknown provider', dispatchedAt: START },
  ])
  const registry = registryOf({}, [adapterOf('codex', [worker]), paseoOf(snapshot)])
  const query = {
    listSessions: () => Promise.resolve([null, { header: {} }, { header: { id: 'native', createdAt: START - 1 } }]),
  }
  corpusOf(registry, {}, () => query)
  expect(await registry.observe(worker.meta.id)).toMatchObject({ header: { parentSession: 'native', origin: 'subagent' } })
  expect(await registry.observe('ext:codex:../invalid')).toBeNull()

  const historical = { type: 'subagent/catalog', seq: 0, data: { childId: worker.meta.id } }
  const owned = { type: 'subagent/catalog', seq: 2, data: { childId: 'ext:paseo:unknown' } }
  const observation = {
    source: 'prepared', revision: 'native-1', inheritedEventCount: 1,
    events: [historical, owned, { type: 'subagent/catalog', seq: 3, data: {} }, { type: 'other' }, null],
    [Symbol.dispose]: vi.fn(),
  }
  const augmented = registry.augmentNative('native', observation, topology) as typeof observation
  expect(augmented.events).toHaveLength(6)
  expect(augmented.events.at(-1)).toMatchObject({ seq: 4, time: START + 1_000, data: { childId: worker.meta.id } })
  expect(augmented).toMatchObject({ source: 'cold', cursor: 4, revision: expect.stringMatching(/^[a-f0-9]{64}$/u) })
  expect(observation.events).toHaveLength(5)
  augmented[Symbol.dispose]()
  expect(observation[Symbol.dispose]).toHaveBeenCalledTimes(1)
  expect(registry.augmentNative('native', null, topology)).toBeNull()
  expect(registry.augmentNative('unlinked', observation, topology)).toBe(observation)

  const live = { events: [{ type: 'subagent/catalog', seq: 0, data: { childId: worker.meta.id } }] }
  expect(appendDelegations(live, delegations.slice(0, 1))).toBe(live)
  expect(appendDelegations(live, delegations)).not.toHaveProperty('revision')
  expect(appendDelegations(live, [])).toBe(live)

  const failed = { ...topology, delegationsOf: () => { throw new Error('topology unavailable') } }
  expect(registry.augmentNative('native', observation, failed)).toBe(observation)
})

test('uses metadata during refused or failed reads and refolds a corrupt shard', async () => {
  const good = refOf('codex', 'worker')
  const gone = refOf('codex', 'gone')
  const unavailable = refOf('codex', 'unavailable')
  const bad = refOf('codex', 'bad')
  const canceled = refOf('codex', 'canceled')
  const adapter = adapterOf('codex', [good])
  const bounds = { ...resolveBounds({}), headOnly: true }
  const versions = overviewFoldVersions()
  const run = async (sessions: DiscoveredExternalSession[], gate = OPEN_GATE, signal = new AbortController().signal) => {
    const baseline = await externalCache.loadExternalSessions([{ adapter, root, sessions }], true, versions, signal)
    const rows = new Map(baseline.sessions.map(session => [session.id, session]))
    await baseline.foldPending(gate, bounds, (session) => { rows.set(session.id, session) })
    return { ...baseline, sessions: [...rows.values()] }
  }
  await run([good])
  const [file] = await readdir(cacheDirectory())
  const path = join(cacheDirectory(), file)
  const raw = JSON.parse(await readFile(path, 'utf8')) as Record<string, { key: string; materialization: { values: unknown } }>
  raw[good.meta.id].materialization.values = {}
  await put(path, JSON.stringify(raw))
  expect((await run([good])).sessions[0].activity?.days[DAY].tokens).toBe(11)
  expect(adapter.readEvents).toHaveBeenCalledTimes(2)

  const pruned = await externalCache.loadExternalSessions([], true, versions, new AbortController().signal)
  await rm(path)
  await pruned.foldPending(OPEN_GATE, bounds, () => {})
  await expect(readFile(path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  await put(path, '[')
  expect((await run([good], SKIP_GATE)).sessions[0].activity).toBeNull()
  await put(path, 'null')
  expect((await run([good], SKIP_GATE)).sessions[0].activity).toBeNull()
  expect(adapter.readEvents).toHaveBeenCalledTimes(2)

  adapter.stat.mockImplementation(async (session) => {
    if (session === gone) return null
    if (session === unavailable) throw new Error('unavailable')
    await Promise.resolve()
    return { revision: '2' }
  })
  adapter.readEvents.mockImplementation(async (session) => {
    if (session === canceled) return null
    await Promise.resolve()
    return { revision: '2', events: [{ ...eventsOf(1)[0], seq: NaN }] }
  })
  const unreadable = await run([gone, unavailable, bad, canceled])
  expect(unreadable.refs.map(ref => ref.meta.id).sort()).toEqual([bad.meta.id, canceled.meta.id, unavailable.meta.id].sort())
  expect(unreadable.sessions.every(session => session.activity === null)).toBe(true)

  adapter.stat.mockResolvedValue({ revision: 'fresh' })
  adapter.readEvents.mockResolvedValue({ revision: 'fresh', events: eventsOf(77) })
  const inaccessible = join(root, 'not-a-directory')
  await put(inaccessible, '')
  vi.stubEnv('DSH_HOME', inaccessible)
  expect((await run([good])).sessions[0].activity?.days[DAY].tokens).toBe(78)
  expect(await readFile(inaccessible, 'utf8')).toBe('')
})

test('shares discovery with topology and recovers stale scans on TTL, idle, and configuration changes', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const config: Config = {}
  const session = refOf('codex', 'worker')
  const unsupported = nodeOf('native', { targetRef: { harness: 'dsh', nativeSessionId: 'native' } })
  const codex = adapterOf('codex', [session, refOf('claude', 'invalid')])
  const paseo = paseoOf({ ...EMPTY, nodes: [unsupported] })
  const registry = registryOf(config, [codex, paseo])
  const native = vi.fn<() => Promise<unknown>>()
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValue([])
  const corpus = corpusOf(registry, config, () => ({ listSessions: native }))
  const [topology, overview] = await Promise.all([corpus.topology(), corpus.read()])
  expect(topology).toBeUndefined()
  expect(overview?.sessions).toHaveLength(2)
  await untilPending(corpus)
  expect(codex.discover).toHaveBeenCalledTimes(1)
  expect(paseo.discoverTopology).toHaveBeenCalledTimes(1)
  expect((await corpus.topology())?.stubs.size).toBe(1)
  await vi.advanceTimersByTimeAsync(5_000)
  expect((await corpus.read())?.pending).toBe(0)
  expect(native).toHaveBeenCalledTimes(1)
  expect(codex.stat).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(20_000)
  expect((await corpus.read())?.sessions).toHaveLength(2)
  expect(native).toHaveBeenCalledTimes(2)
  expect(codex.stat).toHaveBeenCalledTimes(2)
  expect(codex.readEvents).toHaveBeenCalledTimes(1)

  let finish!: (sessions: readonly DiscoveredExternalSession[]) => void
  codex.discover.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  config.externalCodexDir = '/abandoned'
  const abandoned = corpus.read()
  config.externalCodexDir = '/replacement'
  const replacement = corpus.read()
  finish([])
  expect(await abandoned).toBeUndefined()
  expect((await replacement)?.sessions).toHaveLength(2)

  vi.spyOn(externalCache, 'loadExternalSessions').mockRejectedValueOnce(new Error('unexpected cache failure'))
  config.externalCodexDir = '/retry'
  await expect(corpus.read()).rejects.toThrow('unexpected cache failure')
  expect((await corpus.read())?.sessions).toHaveLength(2)
  expect(native).toHaveBeenCalledTimes(5)

  config.externalSources = 'off'
  expect(await corpus.topology()).toBeUndefined()
  expect(await corpus.read()).toBeUndefined()
  expect(await registry.observe(session.meta.id)).toBeNull()
  corpus.dispose()
  config.externalSources = 'on'
  expect(await corpus.read()).toBeUndefined()
})

test('yields and aborts long folds without writing a partial shard and recomputes every event', async () => {
  const session = refOf('codex', 'worker')
  const adapter = adapterOf('codex', [session])
  const events = Array.from({ length: 2_001 }, (_, seq) => ({
    ...eventsOf(1)[1], seq, timestamp: START + seq,
  }))
  let started!: () => void
  const began = new Promise<void>(resolve => { started = resolve })
  let finish!: () => void
  const mayFinish = new Promise<void>(resolve => { finish = resolve })
  adapter.readEvents.mockImplementationOnce(async () => {
    started()
    await mayFinish
    return { revision: '1', events }
  }).mockResolvedValue({ revision: '1', events })
  const registry = registryOf({}, [adapter])
  const corpus = corpusOf(registry)
  const pending = await corpus.read()
  expect(pending?.pending).toBe(1)
  await began
  corpus.dispose()
  finish()
  expect(await corpus.read()).toBeUndefined()
  await expect(readdir(cacheDirectory())).rejects.toMatchObject({ code: 'ENOENT' })
  const next = corpusOf(registry)
  expect((await untilPending(next))?.sessions[0].activity?.days[DAY].tokens).toBe(4_002)
  expect(adapter.readEvents).toHaveBeenCalledTimes(2)
})

test('serves Paseo delegations on a mounted native Fleet route and releases the harness observation', async () => {
  const native = nodeOf('lead', { targetRef: { harness: 'dsh', nativeSessionId: 'native' } })
  const child = nodeOf('helper', { provider: 'opencode' }, { title: 'Helper' })
  let inside = false
  const { admit } = OPEN_GATE
  vi.spyOn(coldRead, 'makeColdReadGate').mockReturnValue({
    async admit(read) {
      expect(inside).toBe(false)
      inside = true
      try {
        return await admit(read)
      } finally {
        inside = false
      }
    },
  })
  const scan = vi.spyOn(ExternalRegistry.prototype, 'discoverAll').mockImplementation((sources) => {
    expect(inside).toBe(false)
    const topology = { ...EMPTY, nodes: [native, child], edges: [{ parentId: 'lead', childId: 'helper', kind: 'spawn' as const }] }
    return Promise.resolve({
      harnesses: [],
      complete: true,
      topologies: sources.has('paseo') ? [topology] : [],
    })
  })
  const release = vi.fn()
  const observation = {
    source: 'live',
    header: { id: 'native', createdAt: START },
    cursor: -1,
    events: [],
    [Symbol.dispose]: release,
  }
  const listSessions = vi.fn(() => Promise.resolve([{ header: observation.header }]))
  const observeSession = vi.fn(() => {
    expect(inside).toBe(true)
    return Promise.resolve(observation)
  })
  const projections = { register: vi.fn() }
  const fake = fakeCtx({ connection: connectionOf(), sessionQuery: { listSessions, observeSession } }, { sessionProjections: projections })
  cleanup.push(fake.dispose)
  Object.assign(fake.ctx, { fiber: { name: 'dsh-context' } })
  apply(fake.ctx, {})

  expect(await post(fake, FLEET_ROUTE, { sessionId: 'native', summary: true })).toMatchObject({
    value: {
      rootId: 'native',
      familySize: 2,
      family: [{ id: 'native' }, { id: child.session.id, parentId: 'native' }],
      members: [{ id: child.session.id, label: 'Helper', mode: 'external' }],
    },
  })
  expect(scan.mock.calls.map(([sources]) => [...sources])).toEqual([['paseo'], []])
  expect(listSessions).toHaveBeenCalledTimes(1)
  expect(observeSession).toHaveBeenCalledExactlyOnceWith('native', { projectionMode: 'none' })
  expect(release).toHaveBeenCalledTimes(1)
  expect(observation.events).toEqual([])
})

test('returns cached and metadata rows before 600 cold folds and publishes progress automatically', async () => {
  const cached = refOf('codex', 'cached')
  const adapter = adapterOf('codex', [cached])
  const controller = new AbortController()
  const seed = await externalCache.loadExternalSessions([{ adapter, root: '', sessions: [cached] }], true, overviewFoldVersions(), controller.signal)
  await seed.foldPending(OPEN_GATE, resolveBounds({}), () => {})
  adapter.discover.mockResolvedValue([cached, ...Array.from({ length: 600 }, (_, id) => refOf('codex', `session-${id}`))])
  adapter.readEvents.mockClear()
  let concurrentStats = 0
  let peakStats = 0
  adapter.stat.mockImplementation(async () => {
    peakStats = Math.max(peakStats, ++concurrentStats)
    await new Promise<void>(resolve => { setImmediate(resolve) })
    concurrentStats--
    return { revision: '1' }
  })
  let started!: () => void
  let blocked!: () => void
  let finishOne!: () => void
  let finishTwo!: () => void
  const began = new Promise<void>(resolve => { started = resolve })
  const nextBegan = new Promise<void>(resolve => { blocked = resolve })
  const one = new Promise<void>(resolve => { finishOne = resolve })
  const two = new Promise<void>(resolve => { finishTwo = resolve })
  cleanup.push(finishOne, finishTwo)
  adapter.readEvents.mockImplementationOnce(async () => {
    started()
    await one
    return { revision: '1', events: eventsOf(10) }
  }).mockImplementationOnce(async () => {
    blocked()
    await two
    return { revision: '1', events: eventsOf(10) }
  })
  const registry = registryOf({}, [adapter])
  const changes = vi.fn()
  const gate: coldRead.ColdReadGate = {
    admit(read, options) {
      expect(options?.priority).toBe('background')
      return read()
    },
  }
  const corpus = new ExternalCorpus(registry, gate, {}, () => undefined, changes)
  cleanup.push(() => { corpus.dispose() })
  const fake = fakeCtx({
    connection: connectionOf(), sessionQuery: { listSessions: () => Promise.resolve([]) }, sessions: {},
    sessionProjectionCache: {}, sessionProjections: {},
  })
  cleanup.push(fake.dispose)
  watchOverviewRoute(fake.ctx, fakeCost(true), fakeBackfill(fakeState()), { external: corpus })

  const initial = await overview(fake, 'summary')
  expect(initial).toMatchObject({
    summary: { sessions: 601, tokens: 11, coverage: { covered: 1, remaining: 600, complete: false } },
  })
  expect(changes).not.toHaveBeenCalled()
  expect(peakStats).toBeGreaterThan(1)
  expect(peakStats).toBeLessThanOrEqual(8)
  await began
  finishOne()
  await nextBegan
  expect(await overview(fake, 'summary', {}, initial.revision)).toMatchObject({
    summary: { sessions: 601, tokens: 22, coverage: { covered: 2, remaining: 599, complete: false } },
  })
  expect(changes).toHaveBeenCalledTimes(1)
  finishTwo()
  await untilPending(corpus, 0, 15_000)
  expect(changes).toHaveBeenCalledTimes(600)
  expect(adapter.discover).toHaveBeenCalledTimes(1)
  expect(adapter.readEvents).toHaveBeenCalledTimes(600)
  expect(await overview(fake, 'summary')).toMatchObject({
    summary: { sessions: 601, tokens: 6_611, coverage: { covered: 601, remaining: 0, complete: true } },
  })
})

test('only scans Paseo for empty topology and discovers referenced harnesses when needed', async () => {
  const codex = refOf('codex', 'worker')
  const claude = refOf('claude', 'untouched')
  const codexAdapter = adapterOf('codex', [codex])
  const claudeAdapter = adapterOf('claude', [claude])
  const antigravityAdapter = adapterOf('antigravity', [])
  const parent = nodeOf('parent')
  const child = nodeOf('worker-agent', { targetRef: { harness: 'codex', nativeSessionId: 'worker' } })
  const paseo = paseoOf(EMPTY)
  const config: Config = {}
  const registry = registryOf(config, [paseo, claudeAdapter, codexAdapter, antigravityAdapter])
  const corpus = corpusOf(registry, config)
  const discover = vi.spyOn(registry, 'discoverAll').mockRejectedValueOnce(new Error('unavailable'))
  expect(await corpus.topology()).toBeUndefined()
  expect(discover).toHaveBeenCalledExactlyOnceWith(new Set(['paseo']))
  expect(await corpus.topology()).toBeUndefined()
  expect(await corpus.topology(['native'])).toBeUndefined()
  expect(paseo.discoverTopology).toHaveBeenCalledTimes(1)
  for (const adapter of [codexAdapter, claudeAdapter, antigravityAdapter]) expect(adapter.discover).not.toHaveBeenCalled()

  config.externalPaseoDir = '/no-edges'
  paseo.discoverTopology.mockResolvedValue({ ...EMPTY, nodes: [parent, child] })
  expect(await corpus.topology([codex.meta.id])).toBeUndefined()
  expect(await registry.observe(child.session.id)).toMatchObject({ header: { id: child.session.id }, events: [] })
  expect(await registry.observe(claude.meta.id)).not.toBeNull()
  expect(claudeAdapter.discover).toHaveBeenCalledTimes(1)
  expect(codexAdapter.discover).not.toHaveBeenCalled()
  expect(antigravityAdapter.discover).not.toHaveBeenCalled()

  config.externalPaseoDir = '/with-edges'
  paseo.discoverTopology.mockResolvedValue({ ...EMPTY, nodes: [parent, child], edges: [{ parentId: parent.id, childId: child.id, kind: 'spawn' }] })
  expect(await corpus.topology(['native'])).toBeUndefined()
  const topology = await corpus.topology([parent.session.id])
  expect(topology?.delegationsOf(parent.session.id)).toMatchObject([{ childId: codex.meta.id }])
  expect((await registry.observe(codex.meta.id))?.header).toMatchObject({ parentSession: parent.session.id })
  expect(codexAdapter.discover).toHaveBeenCalledTimes(1)
  expect(claudeAdapter.discover).toHaveBeenCalledTimes(1)
  expect(antigravityAdapter.discover).not.toHaveBeenCalled()

  config.externalPaseoDir = '/pending'
  let started!: () => void
  let resolve!: (sessions: readonly DiscoveredExternalSession[]) => void
  const pending = new Promise<readonly DiscoveredExternalSession[]>(next => { resolve = next })
  const began = new Promise<void>(done => { started = done })
  codexAdapter.discover.mockImplementationOnce(() => {
    started()
    return pending
  })
  const stale = corpus.topology([parent.session.id])
  await began
  config.externalPaseoDir = '/changed'
  resolve([codex])
  expect(await stale).toBeUndefined()
})

test('uses the native workspace title for linked worktrees and siblings with normalized repository paths', async () => {
  const linked = nodeOf('linked', { targetRef: { harness: 'dsh', nativeSessionId: 'linked' }, workspaceId: 'worktree' })
  const attached = nodeOf('attached', { targetRef: { harness: 'dsh', nativeSessionId: 'attached' }, workspaceId: 'worktree' })
  const rootStub = nodeOf('filesystem', { workspaceId: 'root' })
  const paseo = paseoOf({
    ...EMPTY, nodes: [linked, attached, rootStub],
    workspaces: [
      { id: 'worktree', projectId: 'project', cwd: '/worktree', mainRepoRoot: '/source/repo///' },
      { id: 'root', projectId: 'filesystem', cwd: '/', mainRepoRoot: '/' },
    ],
  })
  const registry = registryOf({}, [paseo])
  const listed = [
    recordOf('linked', { live: true, cwd: '/worktree', createdAt: START }),
    recordOf('sibling', { live: true, cwd: '/source/repo/', createdAt: START }),
    recordOf('attached', { live: true, cwd: '/source/repo', createdAt: START }),
  ]
  const query = { listSessions: () => Promise.resolve(listed) }
  const corpus = corpusOf(registry, {}, () => query)
  const state = [
    { path: '/source/repo/', title: 'Shared project', sessionIds: ['sibling', 'attached'] },
    { path: '/source/repo', title: 'Ignored duplicate', sessionIds: [] },
    { path: '', title: 'Other project', sessionIds: [] },
  ]
  const fake = fakeCtx({
    connection: connectionOf(), sessionQuery: query, sessions: { get: () => ({ seq: 1 }) },
    sessionProjectionCache: {}, sessionProjections: { snapshot: () => ({ asOfSeq: 1, values: {} }) },
    workspaceRegistry: { list: () => state },
  })
  cleanup.push(fake.dispose)
  watchOverviewRoute(fake.ctx, fakeCost(true), fakeBackfill(fakeState()), { external: corpus })
  expect(await overview(fake, 'page')).toMatchObject({
    page: { groups: [{ key: 'Shared project', count: 3 }, { key: '/', count: 1 }] },
  })
})

test('propagates an aborted adapter read out of the background fold without writing', async () => {
  const row = refOf('codex', 'worker')
  const adapter = adapterOf('codex', [row])
  const controller = new AbortController()
  const canceled = new Error('canceled background read')
  adapter.readEvents.mockImplementationOnce(() => {
    controller.abort(canceled)
    return Promise.reject(canceled)
  })
  const cache = await externalCache.loadExternalSessions([{ adapter, root, sessions: [row] }], true, overviewFoldVersions(), controller.signal)
  const publish = vi.fn()
  await expect(cache.foldPending(OPEN_GATE, resolveBounds({}), publish)).rejects.toBe(canceled)
  expect(publish).not.toHaveBeenCalled()
  await expect(readdir(cacheDirectory())).rejects.toMatchObject({ code: 'ENOENT' })
})

test('discards an obsolete cache load and cancels a scan disposed mid-stat', async () => {
  const session = refOf('codex', 'worker')
  const adapter = adapterOf('codex', [session])
  const config: Config = {}
  const registry = registryOf(config, [adapter])
  const corpus = corpusOf(registry, config)
  const load = externalCache.loadExternalSessions
  let loaded!: () => void
  let finish!: () => void
  const began = new Promise<void>(resolve => { loaded = resolve })
  const ready = new Promise<void>(resolve => { finish = resolve })
  vi.spyOn(externalCache, 'loadExternalSessions').mockImplementationOnce(async (...args) => {
    const result = await load(...args)
    loaded()
    await ready
    return result
  })
  const obsolete = corpus.read()
  await began
  config.externalCodexDir = '/changed'
  finish()
  expect(await obsolete).toBeUndefined()

  let reading!: () => void
  let reject!: (error: Error) => void
  const start = new Promise<void>(resolve => { reading = resolve })
  const interrupted = new Promise<never>((_resolve, stop) => { reject = stop })
  adapter.stat.mockImplementationOnce(() => {
    reading()
    return interrupted
  })
  const pending = corpus.read()
  await start
  corpus.dispose()
  reject(new Error('scan interrupted'))
  expect(await pending).toBeUndefined()
  expect(adapter.readEvents).not.toHaveBeenCalled()
})

test('stops publishing folds when the configured root changes during a read', async () => {
  const session = refOf('codex', 'worker')
  const adapter = adapterOf('codex', [session])
  const config: Config = {}
  const registry = registryOf(config, [adapter])
  const corpus = corpusOf(registry, config)
  let started!: () => void
  let finish!: () => void
  const began = new Promise<void>(resolve => { started = resolve })
  const ready = new Promise<void>(resolve => { finish = resolve })
  adapter.readEvents.mockImplementationOnce(async () => {
    started()
    await ready
    return { revision: '1', events: eventsOf(10) }
  })
  expect((await corpus.read())?.pending).toBe(1)
  await began
  config.externalCodexDir = '/replacement'
  finish()
  await vi.waitFor(() => {
    expect(adapter.readEvents.mock.calls[0][1]?.signal?.aborted).toBe(true)
  })
  await expect(readdir(cacheDirectory())).rejects.toMatchObject({ code: 'ENOENT' })
})

test('keeps external parent chains reachable, including orphaned and cyclic linked metadata', () => {
  const parent = refOf('claude', 'parent', { origin: 'subagent', parentSession: 'ext:claude:child' })
  const child = refOf('claude', 'child', { origin: 'subagent', parentSession: parent.meta.id })
  const orphan = refOf('claude', 'orphan', { origin: 'subagent', parentSession: 'ext:claude:missing' })
  const topology = mergeTopology([parent, child, orphan], undefined, [])
  expect(topology.familyOf(child.meta.id)?.map(row => row.id)).toEqual([parent.meta.id, child.meta.id])
  expect(topology.familyOf(orphan.meta.id)?.map(row => row.id)).toEqual([orphan.meta.id])
})

test('finds Claude families without the overview corpus or a Paseo link', async () => {
  const a = refOf('claude', 'root')
  const b = refOf('claude', 'worker', { origin: 'subagent', parentSession: a.meta.id, title: 'Worker' })
  const c = refOf('claude', 'fork', { origin: 'side', parentSession: a.meta.id, cwd: '/fork' })
  const config: Config = {}
  const registry = registryOf(config, [adapterOf('claude', [a, b, c])])
  const corpus = corpusOf(registry, config)
  const discover = registry.discoverAll.bind(registry)
  vi.spyOn(registry, 'discoverAll')
    .mockImplementationOnce(discover)
    .mockRejectedValueOnce(new Error('temporary discovery failure'))
  await expect(corpus.familyOf(b.meta.id)).resolves.toBeUndefined()
  expect(await corpus.familyOf(b.meta.id)).toMatchObject([{ id: a.meta.id }, { id: b.meta.id, title: 'Worker', parentId: a.meta.id }])
  expect(await corpus.familyOf(c.meta.id)).toBeUndefined()
  expect(await corpus.familyOf('native')).toBeUndefined()
  expect(await corpus.familyOf('ext:paseo:absent')).toBeUndefined()
  config.externalSources = 'off'
  expect(await corpus.familyOf(b.meta.id)).toBeUndefined()
})

test('keeps native-only families on the native Fleet wire and discards stale external discovery', async () => {
  const native = mergeTopology([], undefined, [
    { id: 'native', createdAt: START, cwd: '/work' },
    { id: 'worker', createdAt: START + 1, parentSession: 'native', origin: 'subagent' },
  ])
  expect(native.familyOf('native')).toBeUndefined()
  const config: Config = {}
  const adapter = adapterOf('claude', [])
  adapter.discover.mockImplementationOnce(async () => {
    config.externalSources = 'off'
    return []
  })
  const registry = registryOf(config, [adapter])
  const corpus = corpusOf(registry, config)
  expect(await corpus.familyOf('ext:claude:root')).toBeUndefined()
  expect(adapter.discover).toHaveBeenCalledTimes(1)
})
