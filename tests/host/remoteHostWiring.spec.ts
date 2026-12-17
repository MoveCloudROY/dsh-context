import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ANALYSIS_ROUTE } from '../../src/host/analysis/route'
import { PRICE_BOOK_FILE, PRICE_BOOK_FORMAT } from '../../src/host/catalog'
import { COMMANDS_ROUTE } from '../../src/host/commandPages'
import type { Config } from '../../src/host/config'
import { DETAIL_ROUTE } from '../../src/host/detail'
import { createCodexAdapter } from '../../src/host/external/codex'
import { ExternalCorpus } from '../../src/host/external/corpus'
import { parseRemotePaseoConfig } from '../../src/host/external/remoteConfig'
import * as remoteMirror from '../../src/host/external/remoteMirror'
import { RemoteMirrorManager } from '../../src/host/external/remoteMirror'
import * as remoteTransport from '../../src/host/external/remoteTransport'
import type { RemoteChunkResult, RemotePaseoSpec, RemoteTransport } from '../../src/host/external/remoteTypes'
import { ExternalRegistry } from '../../src/host/external/registry'
import { CONTENT_ROUTE, EXTERNAL_PREPARE_ROUTE, EXTERNAL_SOURCES_ROUTE } from '../../src/host/external/routes'
import { mergeTopology } from '../../src/host/external/topology'
import type { CanonicalEvent, DiscoveredExternalSession, HarnessAdapter, OrchestratorNode, OrchestratorSnapshot } from '../../src/host/external/types'
import { FACTS_ROUTE } from '../../src/host/facts'
import { FLEET_ROUTE } from '../../src/host/fleet'
import { HEADS_ROUTE } from '../../src/host/headsRoute'
import { HISTORY_ROUTE } from '../../src/host/history'
import { apply } from '../../src/host/index'
import { OVERVIEW_ROUTE } from '../../src/host/overview'
import { formatExternalSessionId, type ExternalSessionMeta } from '../../src/shared/external'
import { OPEN_GATE, connectionOf, fakeCtx, postJson, type FakeCtx } from './helpers/ctx'
import { WIDE_RANGE } from './helpers/overview'
import { assertPlainJson } from './helpers/projection'

const RAW = 'alpha=https://relay.test/#offer=invite-token|ssh://user@private.test,beta=user@beta.test'
const UUID = '00000000-0000-4000-8000-000000000001'
const CHILD = '00000000-0000-4000-8000-000000000002'
const DATE = '2026-11-21T12:00:00.000Z'
const START = Date.parse(DATE)
const EMPTY: OrchestratorSnapshot = { nodes: [], edges: [], projects: [], workspaces: [] }
const CLAUDE_PATH = `claude/projects/repo/${UUID}.jsonl`
const CHILD_PATH = `claude/projects/repo/${CHILD}.jsonl`
const PASEO_ROOT = 'paseo/agents/repo'
let root: string
const cleanup: (() => void | Promise<void>)[] = []

beforeEach(async () => {
  await mkdir('.tmp', { recursive: true })
  root = await mkdtemp(resolve('.tmp', 'p2d-host-'))
  vi.stubEnv('DSH_HOME', join(root, 'dsh'))
})

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

async function put(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, contents)
}

function transcript(prompt: string, inputTokens: number): string {
  return [
    {
      type: 'user', uuid: 'prompt', timestamp: DATE, cwd: '/work/repo',
      message: { role: 'user', content: prompt },
    },
    {
      type: 'assistant', uuid: 'reply', parentUuid: 'prompt', timestamp: DATE,
      message: {
        id: 'message', role: 'assistant', model: 'claude-test',
        content: [{ type: 'thinking', thinking: 'Check the plan' }, { type: 'text', text: 'Finished' }],
        usage: { input_tokens: inputTokens, output_tokens: 2 },
      },
    },
  ].map(row => JSON.stringify(row)).join('\n') + '\n'
}

function agent(id: string, target: string, title: string, parent?: string): string {
  return JSON.stringify({
    id, provider: 'claude', title, createdAt: DATE, persistence: { sessionId: target },
    ...(parent === undefined ? {} : { labels: { 'paseo.parent-agent-id': parent } }),
  })
}

function fileTransport(files: Readonly<Record<string, string>>, wait?: { path: string; ready: Promise<void> }) {
  const contents = new Map(Object.entries(files).map(([path, text]) => [path, Buffer.from(text)]))
  return {
    kind: 'ssh',
    probe: vi.fn<RemoteTransport['probe']>().mockResolvedValue({ hostname: 'mirror.test' }),
    listFiles: vi.fn<RemoteTransport['listFiles']>().mockResolvedValue([...contents].map(([relPath, data], index) => ({
      relPath, absPath: `/remote/${relPath}`, ino: index + 1, size: data.length, mtimeMs: START,
    }))),
    readChunk: vi.fn<RemoteTransport['readChunk']>().mockImplementation(async ({ relPath }, offset, maxBytes): Promise<RemoteChunkResult> => {
      if (relPath === wait?.path) await wait.ready
      const source = contents.get(relPath)
      assert.ok(source)
      const data = source.subarray(offset, offset + maxBytes)
      return { data, size: source.length, eof: offset + data.length === source.length }
    }),
  } satisfies RemoteTransport
}

async function post(fake: FakeCtx, path: string, body: unknown = {}) {
  const route = fake.routes.get(path)
  assert.ok(route?.fetch)
  return postJson(route, path, body)
}

function overview(fake: FakeCtx, part: string, scope: Record<string, unknown> = {}) {
  return post(fake, OVERVIEW_ROUTE, { part, scope: { range: WIDE_RANGE, ...scope } })
}

function boot(config: Config, observeSession: (id: string) => Promise<unknown>) {
  const projections = { register: vi.fn(), snapshot: vi.fn() }
  const fake = fakeCtx({
    connection: connectionOf(),
    sessions: { get: () => undefined },
    sessionQuery: { listSessions: () => Promise.resolve([]), observeSession },
    sessionProjectionCache: { cachedSnapshot: () => undefined },
    sessionProjections: projections,
  }, { sessionProjections: projections })
  Object.assign(fake.ctx, { fiber: { name: 'dsh-context' } })
  cleanup.push(fake.dispose)
  apply(fake.ctx, config)
  return fake
}

test('serves mirrored facts, content, fleet, analysis and host-filtered overview through the plugin', async () => {
  const transfer = deferred<void>()
  const alpha = fileTransport({
    [`${PASEO_ROOT}/lead.json`]: agent('lead', UUID, 'Remote lead'),
    [`${PASEO_ROOT}/worker.json`]: agent('worker', CHILD, 'Remote worker', 'lead'),
    [CLAUDE_PATH]: transcript('Remote work', 30),
    [CHILD_PATH]: transcript('Remote delegation', 12),
  }, { path: CHILD_PATH, ready: transfer.promise })
  const beta = fileTransport({ [`${PASEO_ROOT}/lead.json`]: agent('lead', UUID, 'Offline transcript') })
  vi.spyOn(remoteTransport, 'createRemoteTransport').mockImplementation(spec => spec.id === 'alpha' ? alpha : beta)
  const dispose = vi.spyOn(RemoteMirrorManager.prototype, 'dispose')
  const local = join(root, 'local')
  await Promise.all([
    put(join(local, CLAUDE_PATH), transcript('Local work', 5)),
    put(join(local, PASEO_ROOT, 'lead.json'), agent('lead', UUID, 'Local lead')),
    put(join(root, 'dsh', 'storages', 'dsh-context', PRICE_BOOK_FILE), JSON.stringify({
      format: PRICE_BOOK_FORMAT, fetchedAt: Date.now(), source: {},
    })),
  ])
  const observeSession = vi.fn().mockResolvedValue(null)
  const config: Config = {
    externalPaseoDir: join(local, 'paseo'),
    externalClaudeDir: join(local, 'claude', 'projects'),
    externalCodexDir: join(local, 'codex'),
    externalAntigravityDir: join(local, 'antigravity'),
    externalPaseoRemotes: RAW,
  }
  const fake = boot(config, observeSession)
  cleanup.push(() => { transfer.resolve() })

  const sources = await post(fake, EXTERNAL_SOURCES_ROUTE)
  expect(sources).toMatchObject({ value: { remotes: [{ hostId: 'alpha', label: 'alpha' }, { hostId: 'beta', label: 'beta' }] } })
  expect(await post(fake, EXTERNAL_SOURCES_ROUTE, { syncHost: 'alpha' })).toMatchObject({ ok: true })
  for (const secret of ['endpoint', 'sshTarget', '#offer=', 'invite-token', 'user@private.test']) {
    expect(JSON.stringify(sources)).not.toContain(secret)
  }
  const parentId = formatExternalSessionId('claude', UUID, 'alpha')
  const childId = formatExternalSessionId('claude', CHILD, 'alpha')
  const stubId = formatExternalSessionId('paseo', 'worker', 'alpha')
  const betaId = formatExternalSessionId('paseo', 'lead', 'beta')
  const localId = formatExternalSessionId('claude', UUID)
  await vi.waitFor(async () => {
    const view = await overview(fake, 'page', { host: 'alpha' })
    expect(view).toMatchObject({ value: { page: { items: [{ id: parentId, hostId: 'alpha', fidelity: 'full', tokens: 32 }] } } })
  }, { timeout: 3_000 })
  expect(await post(fake, FLEET_ROUTE, { sessionId: parentId, summary: true })).toMatchObject({
    value: { family: [{ id: parentId }, { id: stubId, fidelity: 'metadata-only' }] },
  })
  const first = await overview(fake, 'page', { host: 'local' })
  expect(first).toMatchObject({ value: { page: { items: [{ id: localId, title: 'Local lead' }] } } })
  await vi.waitFor(async () => {
    expect(await overview(fake, 'page', { host: 'beta' })).toMatchObject({
      value: { page: { items: [{ id: betaId, hostId: 'beta', title: 'Offline transcript', fidelity: 'metadata-only' }] } },
    })
  })
  transfer.resolve()
  await vi.waitFor(async () => {
    expect(await overview(fake, 'summary', { host: 'alpha', source: 'claude' })).toMatchObject({
      value: {
        summary: {
          sessions: 1, tokens: 46, sourceCounts: { claude: 1, paseo: 1 },
          hostCounts: { local: 1, alpha: 1 }, hostLabels: { alpha: 'alpha', beta: 'beta' },
        },
      },
    })
  })
  const scoped = await overview(fake, 'summary', { host: 'alpha', query: 'local lead' })
  expect(scoped).toMatchObject({ value: { summary: { sessions: 0, hostCounts: { local: 1 } } } })
  const all = await overview(fake, 'page', { host: 'all' })
  const invalid = await overview(fake, 'page', { host: '../bad' })
  expect(invalid).toEqual(all)
  expect(all).toMatchObject({
    value: {
      page: { items: expect.arrayContaining([expect.objectContaining({ id: parentId, hostLabel: 'alpha', tokens: 46 })]), total: 3 },
    },
  })
  expect(await overview(fake, 'days', { host: 'alpha' })).toMatchObject({ value: { days: [{ tokens: 46, sessions: 1 }] } })
  expect(await overview(fake, 'summary', { host: 'absent' })).toMatchObject({ value: { summary: { sessionsTotal: 0 } } })

  const facts = await post(fake, FACTS_ROUTE, { sessionId: parentId, parts: ['nodes'] })
  expect(facts).toMatchObject({
    value: { parts: { nodes: { nodes: expect.arrayContaining([expect.objectContaining({ cat: 'user', text: 'Remote work' })]) } } },
  })
  const remoteContent = await post(fake, CONTENT_ROUTE, { sessionId: parentId, seq: 0 })
  expect(remoteContent).toMatchObject({ value: { blocks: [{ kind: 'text', text: 'Remote work' }] } })
  expect(await post(fake, CONTENT_ROUTE, { sessionId: stubId, seq: 0 })).toMatchObject({
    value: { blocks: [{ kind: 'text', text: 'Remote delegation' }] },
  })
  const fleet = await post(fake, FLEET_ROUTE, { sessionId: parentId, summary: true })
  expect(fleet).toMatchObject({
    value: {
      members: [{ id: childId, mode: 'external' }],
      family: [{ id: parentId, hostId: 'alpha', hostLabel: 'alpha' }, { id: childId, parentId, hostId: 'alpha', hostLabel: 'alpha' }],
    },
  })
  expect(await post(fake, FLEET_ROUTE, { sessionId: stubId, summary: true })).toMatchObject({
    value: { family: [{ id: parentId }, { id: childId }] },
  })
  const analysis = await post(fake, ANALYSIS_ROUTE, { sessionId: parentId, parts: ['cot', 'delegation'] })
  expect(analysis).toMatchObject({ value: { sessionId: parentId, parts: { cot: { cotFidelity: 'plaintext' }, delegation: expect.any(Object) } } })
  for (const result of [all, scoped, fleet, facts, remoteContent, analysis]) {
    assertPlainJson(result)
    expect(JSON.stringify(result)).not.toMatch(/invite-token|#offer=|private\.test/u)
  }
  expect(observeSession).not.toHaveBeenCalled()
  config.externalSources = 'off'
  expect(await post(fake, EXTERNAL_SOURCES_ROUTE)).toMatchObject({ value: { enabled: false } })
  expect(await post(fake, CONTENT_ROUTE, { sessionId: parentId, seq: 0 })).toEqual({ ok: true, value: null })
  fake.dispose()
  expect(dispose).toHaveBeenCalledOnce()
  await dispose.mock.results[0].value
})

function meta(source: 'codex' | 'paseo', id: string, extra: Partial<ExternalSessionMeta> = {}): ExternalSessionMeta {
  return { id: formatExternalSessionId(source, id), createdAt: START, updatedAt: START, fidelity: 'full', cotFidelity: 'summary', ...extra }
}

function node(id: string, extra: Partial<OrchestratorNode> = {}): OrchestratorNode {
  return { id, session: meta('paseo', id), ...extra }
}

test('scopes discovery and catalog IDs, unscopes adapter reads, and upgrades a remote stub on demand', async () => {
  const remotes = new RemoteMirrorManager({ rootDir: root })
  remotes.configure(parseRemotePaseoConfig(RAW))
  const registry = new ExternalRegistry({ externalCodexDir: '/local' }, remotes)
  cleanup.push(() => remotes.dispose(), () => { registry.dispose() })
  const files = new Map<string, DiscoveredExternalSession[]>()
  const alphaRoot = remotes.mirrorRoots('alpha')?.codex
  assert.ok(alphaRoot)
  const parent = { ref: join(alphaRoot, 'sessions', 'parent.jsonl'), meta: meta('codex', 'parent') }
  const child = {
    ref: join(alphaRoot, 'sessions', 'child.jsonl'),
    meta: meta('codex', 'child', { parentSession: parent.meta.id, origin: 'subagent' }),
  }
  files.set(alphaRoot, [parent, { ref: join(root, 'moved.jsonl'), meta: meta('codex', 'orphan', { parentSession: 'native' }) }])
  files.set('/local', [{ ...parent, ref: '/local/parent.jsonl' }])
  const events: CanonicalEvent[] = [
    { type: 'subagent/catalog', seq: 0, timestamp: START, data: { childId: child.meta.id } },
    { type: 'subagent/catalog', seq: 1, timestamp: START, data: { childId: 'native' } },
    { type: 'subagent/catalog', seq: 2, timestamp: START, data: null },
    { type: 'tool/result', seq: 3, timestamp: START, data: { childId: child.meta.id } },
  ]
  const adapter = {
    harness: 'codex', version: 1,
    discover: vi.fn<HarnessAdapter['discover']>().mockImplementation(({ root }) => Promise.resolve(files.get(root) ?? [])),
    stat: vi.fn<HarnessAdapter['stat']>().mockResolvedValue({ revision: 'same' }),
    readEvents: vi.fn<HarnessAdapter['readEvents']>().mockResolvedValue({ revision: 'same', events }),
    readContent: vi.fn<HarnessAdapter['readContent']>().mockResolvedValue({ blocks: [{ kind: 'text', text: 'Content' }], truncated: false }),
  } satisfies HarnessAdapter
  registry.register(adapter)
  const snapshot = {
    ...EMPTY,
    nodes: [
      node('target', { targetRef: { harness: 'codex', nativeSessionId: 'child' } }),
      node('external', { targetRef: { harness: 'dsh', nativeSessionId: 'native' } }),
      node('stub'),
    ],
  }
  registry.register({
    orchestrator: 'paseo', version: 1,
    discoverTopology: ({ root }) => Promise.resolve(root === remotes.mirrorRoots('alpha')?.paseo ? snapshot : EMPTY),
  })
  const touch = vi.spyOn(remotes, 'touch')
  const ensure = vi.spyOn(remotes, 'ensureSessionSynced').mockImplementation((host, id) => {
    if (host !== 'alpha' || id !== 'child') return Promise.resolve(false)
    files.set(alphaRoot, [parent, child])
    return Promise.resolve(true)
  })

  const found = await registry.discoverAll(new Set(['codex', 'paseo']))
  expect(found.topology).toEqual(EMPTY)
  expect(found.topologies).toHaveLength(3)
  assertPlainJson(found.topologies)
  expect(found.harnesses.flatMap(({ sessions }) => sessions.map(({ meta }) => meta))).toMatchObject([
    { id: 'ext:codex:parent' }, { id: 'ext:codex@alpha:parent', hostId: 'alpha' }, { id: 'ext:codex@alpha:orphan' },
  ])
  expect(found.harnesses[1].sessions[1].meta).not.toHaveProperty('parentSession')
  const remoteParent = formatExternalSessionId('codex', 'parent', 'alpha')
  const first = await registry.observe(remoteParent)
  expect(first?.events.map(event => event.data)).toEqual([
    { childId: 'ext:codex@alpha:child' }, { childId: 'native' }, null, { childId: 'ext:codex:child' },
  ])
  expect(await registry.observe(remoteParent)).toBe(first)
  expect(adapter.stat).toHaveBeenLastCalledWith({ ref: parent.ref, meta: { ...parent.meta, hostId: 'alpha', hostLabel: 'alpha' } })
  expect(adapter.readEvents).toHaveBeenCalledTimes(1)
  expect(touch).toHaveBeenCalledWith('alpha', 'codex/sessions/parent.jsonl')
  expect(await registry.observe('ext:codex@unknown:parent')).toBeNull()
  await registry.prepareRemote('ext:codex@unknown:parent')
  expect(ensure).not.toHaveBeenCalled()
  expect((await registry.observe('ext:codex@alpha:orphan'))?.header).toMatchObject({ id: 'ext:codex@alpha:orphan' })
  await registry.prepareRemote('ext:paseo@alpha:external')
  expect((await registry.observe('ext:paseo@alpha:external'))?.events).toEqual([])
  await registry.prepareRemote('ext:paseo@alpha:stub')
  expect((await registry.observe('ext:paseo@alpha:stub'))?.events).toEqual([])
  expect(ensure).toHaveBeenLastCalledWith('alpha', 'stub', expect.any(AbortSignal))
  await registry.prepareRemote('ext:paseo@alpha:target')
  expect((await registry.observe('ext:paseo@alpha:target'))?.header).toMatchObject({
    id: 'ext:codex@alpha:child', parentSession: 'ext:codex@alpha:parent',
  })
  expect(ensure).toHaveBeenLastCalledWith('alpha', 'child', expect.any(AbortSignal))
  expect(await registry.readContent('ext:codex@alpha:child', { seq: 0 })).toMatchObject({ blocks: [{ text: 'Content' }] })
  expect(adapter.readContent).toHaveBeenLastCalledWith(expect.objectContaining({ meta: expect.objectContaining({ id: child.meta.id }) }),
    { seq: 0, maxChars: 16_384 })
  await registry.prepareRemote('ext:codex@beta:parent')
  expect(await registry.observe('ext:codex@beta:parent')).toBeNull()
  expect(ensure).toHaveBeenLastCalledWith('beta', 'parent', expect.any(AbortSignal))
  const local = await registry.observe(parent.meta.id)
  registry.noteRemoteChange('alpha')
  expect(await registry.observe(parent.meta.id)).toBe(local)
  expect(await registry.observe(remoteParent)).not.toBe(first)
  vi.spyOn(remotes, 'mirrorRoots').mockReturnValueOnce(undefined)
  expect((await registry.discoverAll(new Set(['codex']))).harnesses.map(({ root }) => root)).not.toContain(alphaRoot)
})

test('loads saved hosts without delaying or publishing an obsolete preference refresh', async () => {
  const config: Config = { externalPaseoRemotes: 'alpha=user@alpha.test', externalPaseoSavedHosts: 'on' }
  const first = deferred<RemotePaseoSpec[]>()
  const second = deferred<RemotePaseoSpec[]>()
  const resolution = vi.fn<NonNullable<ConstructorParameters<typeof ExternalCorpus>[6]>>()
    .mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise)
  const changed = vi.fn()
  const remotes = new RemoteMirrorManager({ rootDir: root })
  const sync = vi.spyOn(remotes, 'syncAll').mockResolvedValue(undefined)
  const registry = new ExternalRegistry(config, remotes)
  const corpus = new ExternalCorpus(registry, OPEN_GATE, config, () => undefined, changed, remotes, resolution)
  cleanup.push(() => { registry.dispose() }, () => { corpus.dispose() })
  expect(await corpus.read()).toMatchObject({ hostLabels: { alpha: 'alpha' }, complete: false })
  expect(resolution).toHaveBeenLastCalledWith('alpha=user@alpha.test', true, expect.any(AbortSignal))
  config.externalPaseoRemotes = 'beta=user@beta.test'
  expect(await corpus.read()).toMatchObject({ hostLabels: { beta: 'beta' } })
  const oldSignal = resolution.mock.calls[0][2]
  expect(oldSignal.aborted).toBe(true)
  first.resolve(parseRemotePaseoConfig('obsolete=user@obsolete.test'))
  second.resolve(parseRemotePaseoConfig('beta=user@beta.test,saved=user@saved.test'))
  await vi.waitFor(async () => {
    expect(await corpus.read()).toMatchObject({ hostLabels: { beta: 'beta', saved: 'saved' }, complete: true })
  })
  expect(sync).toHaveBeenCalledOnce()
  expect(changed).toHaveBeenCalledTimes(3)
})

test('keeps cached mirrors visible during offline refresh and retries after the refresh window', async () => {
  const transfer = deferred<void>()
  const config: Config = { externalPaseoRemotes: 'alpha=user@alpha.test', externalPaseoSavedHosts: 'on' }
  const now = vi.spyOn(Date, 'now')
  const specs = parseRemotePaseoConfig(config.externalPaseoRemotes ?? '')
  const resolution = vi.fn<NonNullable<ConstructorParameters<typeof ExternalCorpus>[6]>>().mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue(specs)
  const physical = join(root, 'physical')
  const symlinked = join(root, 'symlinked')
  await mkdir(physical)
  await symlink(physical, symlinked, 'junction')
  const remotes = new RemoteMirrorManager({
    rootDir: join(symlinked, 'mirrors'),
    transportFactory: () => ({
      ...fileTransport({}),
      probe: async () => {
        await transfer.promise
        return null
      },
    }),
  })
  const registry = new ExternalRegistry(config, remotes)
  const corpus = new ExternalCorpus(registry, OPEN_GATE, config, () => undefined, undefined, remotes, resolution)
  const sync = vi.spyOn(remotes, 'syncAll').mockRejectedValueOnce(new Error('aborted'))
  const touch = vi.spyOn(remotes, 'touch')
  cleanup.push(() => remotes.dispose(), () => { corpus.dispose() }, () => { registry.dispose() }, () => { transfer.resolve() })
  config.externalCodexDir = join(root, 'local-codex')
  const cachedPath = 'codex/sessions/2026/11/21/rollout-cached.jsonl'
  await put(join(physical, 'mirrors', 'alpha', cachedPath), [
    { type: 'session_meta', timestamp: DATE, payload: { id: 'cached', timestamp: DATE, cwd: '/work/cached' } },
    { type: 'response_item', timestamp: DATE, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Cached' }] } },
  ].map(row => JSON.stringify(row)).join('\n'))
  registry.register(createCodexAdapter())
  corpus.refreshRemotes()
  await vi.waitFor(() => { expect(sync).toHaveBeenCalledOnce() })
  const at = Date.now()
  now.mockReturnValue(at + 20_001)
  const syncHost = vi.spyOn(remotes, 'syncHost').mockResolvedValueOnce(true)
  corpus.refreshRemotes('alpha')
  await vi.waitFor(() => { expect(syncHost).toHaveBeenCalledWith('alpha', { force: true, signal: expect.any(AbortSignal) }) })
  now.mockReturnValue(at + 40_002)
  corpus.refreshRemotes()
  expect(sync).toHaveBeenCalledOnce()
  now.mockReturnValue(at + 320_002)
  corpus.refreshRemotes()
  await vi.waitFor(() => { expect(sync).toHaveBeenCalledTimes(2) })
  expect(await corpus.read()).toMatchObject({ hostLabels: { alpha: 'alpha' }, sessions: [{ id: 'ext:codex@alpha:cached' }] })
  expect(await registry.observe('ext:codex@alpha:cached')).toMatchObject({ header: { id: 'ext:codex@alpha:cached' } })
  expect(touch).toHaveBeenCalledWith('alpha', cachedPath)
  transfer.resolve()
  await vi.waitFor(() => { expect(remotes.hosts()[0].status).toBe('offline') })
  expect((await corpus.read())?.sessions).toHaveLength(1)
})

test('deduplicates remote preparation outside the cold read gate and cools down unavailable transcripts', async () => {
  const state = deferred<boolean>()
  const started = deferred<void>()
  cleanup.push(() => { state.resolve(false) })
  const ensure = vi.spyOn(RemoteMirrorManager.prototype, 'ensureSessionSynced').mockImplementationOnce(() => {
    started.resolve()
    return state.promise
  }).mockResolvedValue(true)
  vi.spyOn(RemoteMirrorManager.prototype, 'syncAll').mockResolvedValue(undefined)
  const fake = boot({
    externalPaseoRemotes: 'alpha=user@alpha.test',
    externalClaudeDir: join(root, 'claude'),
    externalCodexDir: join(root, 'codex'),
    externalAntigravityDir: join(root, 'antigravity'),
    externalPaseoDir: join(root, 'paseo'),
  }, async id => ({
    header: { id, createdAt: START },
    events: [{
      type: 'user/message', seq: 0, time: START, surfaceOp: 'append',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Local work' }] },
    }],
  }))
  const sessionId = 'ext:codex@alpha:unavailable'
  const requests = [
    [CONTENT_ROUTE, { sessionId, seq: 0 }],
    [FACTS_ROUTE, { sessionId, parts: ['nodes'] }],
    [DETAIL_ROUTE, { sessionId }],
    [HISTORY_ROUTE, { sessionId, part: 'requests' }],
    [COMMANDS_ROUTE, { sessionId }],
    [FLEET_ROUTE, { sessionId, summary: true }],
    [HEADS_ROUTE, { ids: [sessionId] }],
    [ANALYSIS_ROUTE, { sessionId, parts: ['cot'] }],
  ] as const
  const pending = Promise.all(requests.map(([path, body]) => post(fake, path, body)))
  await started.promise
  expect(await post(fake, FACTS_ROUTE, { sessionId: 'native', parts: ['nodes'] })).toMatchObject({
    ok: true,
    value: { parts: { nodes: { nodes: [expect.objectContaining({ text: 'Local work' })] } } },
  })
  expect(ensure).toHaveBeenCalledOnce()
  state.resolve(false)
  for (const response of await pending) expect(response.ok).toBe(true)
  for (const [path, body] of requests) expect((await post(fake, path, body)).ok).toBe(true)
  expect(ensure).toHaveBeenCalledOnce()
  const now = Date.now()
  vi.spyOn(Date, 'now').mockReturnValue(now + 30_001)
  expect(await post(fake, CONTENT_ROUTE, { sessionId, seq: 0 })).toEqual({ ok: true, value: null })
  expect(await post(fake, CONTENT_ROUTE, { sessionId, seq: 0 })).toEqual({ ok: true, value: null })
  expect(ensure).toHaveBeenCalledTimes(2)
  ensure.mockRejectedValueOnce(new Error('transport failed'))
  const failed = { sessionId: 'ext:codex@alpha:failed', seq: 0 }
  expect(await post(fake, CONTENT_ROUTE, failed)).toEqual({ ok: true, value: null })
  expect(await post(fake, CONTENT_ROUTE, failed)).toEqual({ ok: true, value: null })
  expect(ensure).toHaveBeenCalledTimes(3)
})

test('bounds outstanding priority requests and evicts old cooldowns when full', async () => {
  const manager = new RemoteMirrorManager({ rootDir: root })
  const registry = new ExternalRegistry({}, manager)
  manager.configure(parseRemotePaseoConfig('alpha=user@alpha.test'))
  const reading = deferred<boolean>()
  const started = deferred<void>()
  const ensure = vi.spyOn(manager, 'ensureSessionSynced').mockImplementation(() => {
    if (ensure.mock.calls.length === 64) started.resolve()
    return reading.promise
  })
  cleanup.push(() => manager.dispose(), () => { registry.dispose() }, () => { reading.resolve(false) })
  const pending = Promise.all(Array.from({ length: 64 }, (_, i) => registry.prepareRemote(`ext:codex@alpha:item-${i}`)))
  await started.promise
  await registry.prepareRemote('ext:codex@alpha:saturated')
  expect(ensure).toHaveBeenCalledTimes(64)
  reading.resolve(false)
  await pending
  await registry.prepareRemote('ext:codex@alpha:saturated')
  await registry.prepareRemote('ext:codex@alpha:item-0')
  expect(ensure).toHaveBeenCalledTimes(66)
})

test('coalesces progress across hosts, publishes completion immediately and drops callbacks after disposal', async () => {
  vi.useFakeTimers()
  const buildMirror = vi.spyOn(remoteMirror, 'createRemoteMirrorManager')
  const invalidate = vi.spyOn(ExternalRegistry.prototype, 'noteRemoteChange')
  const fake = boot({}, () => Promise.resolve(null))
  const callbacks = buildMirror.mock.calls[0][0]
  assert.ok(callbacks?.onProgress && callbacks.onChange)
  const { onProgress, onChange } = callbacks
  onProgress('alpha')
  onProgress('alpha')
  onProgress('beta')
  expect(invalidate.mock.calls).toEqual([['alpha']])
  onChange('alpha')
  expect(invalidate.mock.calls).toEqual([['alpha'], ['alpha']])
  await vi.advanceTimersByTimeAsync(14_999)
  expect(invalidate.mock.calls).toEqual([['alpha'], ['alpha']])
  await vi.advanceTimersByTimeAsync(1)
  expect(invalidate.mock.calls).toEqual([['alpha'], ['alpha'], ['beta']])
  onProgress('beta')
  onChange('beta')
  await vi.advanceTimersByTimeAsync(15_000)
  expect(invalidate.mock.calls).toEqual([['alpha'], ['alpha'], ['beta'], ['beta']])
  onProgress('alpha')
  onProgress('beta')
  fake.dispose()
  onChange('beta')
  onProgress('beta')
  await vi.advanceTimersByTimeAsync(15_000)
  expect(invalidate.mock.calls).toEqual([['alpha'], ['alpha'], ['beta'], ['beta'], ['alpha']])
})

test('keeps local native targets separate from identically named remote targets', () => {
  const local = node('root', { targetRef: { harness: 'dsh', nativeSessionId: 'native' } })
  const scoped = (id: string, hostId: string) => meta('paseo', id, { id: formatExternalSessionId('paseo', id, hostId), hostId })
  const remote = node('root', { ...local, session: scoped('root', 'alpha') })
  const child = node('child', { session: scoped('child', 'alpha') })
  const topology = mergeTopology([], [
    { ...EMPTY, nodes: [local] },
    { ...EMPTY, nodes: [remote, child], edges: [{ parentId: 'root', childId: 'child', kind: 'spawn' }] },
  ], [{ id: 'native', createdAt: START }])
  expect(topology.stubs.get(remote.session.id)?.meta.fidelity).toBe('metadata-only')
  expect(topology.delegationsOf('native')).toEqual([])
  expect(topology.familyOf(remote.session.id)).toMatchObject([{ id: remote.session.id }, { id: child.session.id, parentId: remote.session.id }])
})

test('prepares remote Paseo stubs via the prepare route with syncing, ready, offline, cooldown, and saturation states', async () => {
  const manager = new RemoteMirrorManager({ rootDir: root })
  manager.configure(parseRemotePaseoConfig('alpha=user@alpha.test'))
  const registry = new ExternalRegistry({ externalCodexDir: '/local' }, manager)
  cleanup.push(() => manager.dispose(), () => { registry.dispose() })
  const alphaRoot = manager.mirrorRoots('alpha')?.codex
  assert.ok(alphaRoot)
  const files = new Map<string, DiscoveredExternalSession[]>()
  const child = { ref: join(alphaRoot, 'sessions', 'child.jsonl'), meta: meta('codex', 'child') }
  registry.register({
    harness: 'codex', version: 1,
    discover: ({ root: dir }) => Promise.resolve(files.get(dir) ?? []),
    stat: () => Promise.resolve({ revision: 'r1' }),
    readEvents: () => Promise.resolve({ revision: 'r1', events: [] }),
    readContent: () => Promise.resolve(null),
  })
  const snapshot: OrchestratorSnapshot = {
    ...EMPTY,
    nodes: [
      node('target', { targetRef: { harness: 'codex', nativeSessionId: 'child' } }),
      node('dsh-node', { targetRef: { harness: 'dsh', nativeSessionId: 'native' } }),
      node('stub'),
    ],
  }
  registry.register({
    orchestrator: 'paseo', version: 1,
    discoverTopology: ({ root: dir }) => Promise.resolve(dir === manager.mirrorRoots('alpha')?.paseo ? snapshot : EMPTY),
  })
  expect(await registry.prepareRemoteStatus('ext:codex:local')).toEqual({ status: 'metadata-only' })
  expect(await registry.prepareRemoteStatus('ext:codex@unknown:x')).toEqual({ status: 'metadata-only' })
  expect(await registry.prepareRemoteStatus('ext:paseo@alpha:stub')).toEqual({ status: 'metadata-only' })
  expect(await registry.prepareRemoteStatus('ext:paseo@alpha:dsh-node')).toEqual({ status: 'metadata-only' })

  const syncGate = deferred<boolean>()
  cleanup.push(() => { syncGate.resolve(false) })
  const prioritize = vi.spyOn(manager, 'prioritizeSession').mockImplementationOnce(() => syncGate.promise)
  vi.spyOn(manager, 'downloadProgress').mockReturnValueOnce({ syncedBytes: 1024, totalBytes: 4096 })
  const syncing = await registry.prepareRemoteStatus('ext:paseo@alpha:target', { waitMs: 5 })
  expect(syncing).toEqual({ status: 'syncing', syncedBytes: 1024, totalBytes: 4096 })
  expect(prioritize).toHaveBeenCalledWith('alpha', 'child')

  files.set(alphaRoot, [child])
  syncGate.resolve(true)
  expect(await registry.prepareRemoteStatus('ext:paseo@alpha:target', { waitMs: 200 })).toEqual({
    status: 'ready', sessionId: 'ext:codex@alpha:child', fidelity: 'full', cotFidelity: 'summary',
  })
  expect(await registry.prepareRemoteStatus('ext:paseo@alpha:target')).toEqual({
    status: 'ready', sessionId: 'ext:codex@alpha:child', fidelity: 'full', cotFidelity: 'summary',
  })

  prioritize.mockResolvedValueOnce(false).mockResolvedValueOnce(false)
  vi.spyOn(manager, 'hosts').mockReturnValueOnce([
    { hostId: 'alpha', label: 'alpha', transport: 'ssh', status: 'offline' },
  ]).mockReturnValueOnce([
    { hostId: 'alpha', label: 'alpha', transport: 'ssh', status: 'offline' },
  ]).mockReturnValue([
    { hostId: 'alpha', label: 'alpha', transport: 'ssh', status: 'ready' },
  ])
  expect(await registry.prepareRemoteStatus('ext:codex@alpha:missing', { waitMs: 200 })).toEqual({ status: 'offline' })
  expect(await registry.prepareRemoteStatus('ext:codex@alpha:missing', { waitMs: 200 })).toEqual({ status: 'offline' })
  expect(await registry.prepareRemoteStatus('ext:codex@alpha:missing', { force: true, waitMs: 200 })).toEqual({ status: 'metadata-only' })
  prioritize.mockRejectedValueOnce(new Error('transport failed'))
  expect(await registry.prepareRemoteStatus('ext:codex@alpha:rejected')).toEqual({ status: 'metadata-only' })

  const saturated = deferred<boolean>()
  cleanup.push(() => { saturated.resolve(false) })
  prioritize.mockImplementation(() => saturated.promise)
  const fills = Array.from({ length: 64 }, (_, i) =>
    registry.prepareRemoteStatus(`ext:codex@alpha:fill-${i}`, { waitMs: 1 }))
  await Promise.all(fills)
  expect(await registry.prepareRemoteStatus('ext:codex@alpha:overflow', { waitMs: 1 })).toEqual({ status: 'syncing' })
  registry.dispose()
  saturated.resolve(false)
  expect(await registry.prepareRemoteStatus('ext:codex@alpha:after-dispose')).toEqual({ status: 'metadata-only' })
  await registry.prepareRemote('ext:codex@alpha:after-dispose')

  const fake = boot({ externalPaseoRemotes: 'alpha=user@alpha.test' }, () => Promise.resolve(null))
  const prepareRoute = fake.routes.get(EXTERNAL_PREPARE_ROUTE)
  assert.ok(prepareRoute?.fetch)
  const invalid = await prepareRoute.fetch(new Request(`http://local${EXTERNAL_PREPARE_ROUTE}`, { method: 'POST', body: '{bad' }))
  expect(invalid.status).toBe(200)
  expect(await invalid.json()).toMatchObject({ ok: false })
  expect(await post(fake, EXTERNAL_PREPARE_ROUTE, { sessionId: 'not-external' })).toMatchObject({ ok: false })
  expect(await post(fake, EXTERNAL_PREPARE_ROUTE, { sessionId: 'ext:codex:local', force: true })).toEqual({
    ok: true, value: { status: 'metadata-only' },
  })
})

test('remote mirror includes host-scoped catalog CLI subagents and tolerates catalog read failures', async () => {
  const cliCodexPath = 'codex/sessions/2026/12/17/rollout-cli.jsonl'
  const otherCodexPath = 'codex/sessions/2026/12/17/rollout-other.jsonl'
  const cliClaudeId = '11111111-1111-4111-8111-111111111111'
  const cliClaudePath = `claude/projects/repo/${cliClaudeId}.jsonl`
  const files = new Map([
    [cliCodexPath, { data: Buffer.from('cli-codex'), codexId: 'cli-thread' }],
    [otherCodexPath, { data: Buffer.from('other-codex'), codexId: 'other-thread' }],
    [cliClaudePath, { data: Buffer.from('cli-claude') }],
  ])
  const listFiles = vi.fn<RemoteTransport['listFiles']>().mockImplementation(filter => Promise.resolve(
    [...files.entries()]
      .filter(([relPath, item]) => filter?.sessionIds === undefined || !relPath.startsWith('codex/')
        || (item.codexId !== undefined && filter.sessionIds.has(item.codexId)))
      .map(([relPath, item], index) => ({
        relPath, absPath: `/remote/${relPath}`, ino: index + 1, size: item.data.length, mtimeMs: START,
      })),
  ))
  const readChunk = vi.fn<RemoteTransport['readChunk']>().mockImplementation(({ relPath }, offset, bytes) => {
    const data = files.get(relPath)?.data
    if (data === undefined) return Promise.resolve(null)
    const slice = data.subarray(offset, offset + bytes)
    return Promise.resolve({ data: slice, size: data.length, eof: offset + slice.length >= data.length })
  })
  const transport: RemoteTransport = {
    kind: 'ssh',
    probe: vi.fn<RemoteTransport['probe']>().mockResolvedValue({ hostname: 'alpha.test' }),
    listFiles,
    readChunk,
  }
  const catalogEdges = vi.fn()
    .mockResolvedValueOnce([
      { parentId: 'ext:antigravity@alpha:parent', childId: 'ext:codex@alpha:cli-thread' },
      { parentId: 'ext:antigravity@alpha:parent', childId: `ext:claude@alpha:${cliClaudeId}` },
      { parentId: 'ext:antigravity@beta:parent', childId: 'ext:codex@beta:other-thread' },
      { parentId: 'ext:antigravity:local', childId: 'ext:codex:other-thread' },
      { parentId: 'ext:antigravity@alpha:parent', childId: 'ext:paseo@alpha:stub' },
      { parentId: 'ext:antigravity@alpha:parent', childId: 'native-child' },
    ])
    .mockRejectedValueOnce(new Error('cache unavailable'))
  const manager = new RemoteMirrorManager({
    rootDir: join(root, 'mirror'),
    transportFactory: () => transport,
    catalogEdges,
  })
  cleanup.push(() => manager.dispose())
  manager.configure(parseRemotePaseoConfig('alpha=user@alpha.test'))
  expect(await manager.syncHost('alpha')).toBe(true)
  expect(readChunk.mock.calls.map(([entry]) => entry.relPath).sort()).toEqual([cliClaudePath, cliCodexPath])
  expect(await manager.syncHost('alpha', { force: true })).toBe(true)
})

test('throttles mid-sync metadata batch progress notifications and checkpoints within the 5s interval', async () => {
  const entries = Array.from({ length: 130 }, (_, index) => {
    const relPath = `paseo/agents/proj/item-${String(index).padStart(3, '0')}.json`
    const data = Buffer.from(JSON.stringify({ id: `item-${index}` }))
    return {
      entry: { relPath, absPath: `/remote/${relPath}`, ino: index + 1, size: data.length, mtimeMs: START },
      data,
    }
  })
  const byPath = new Map(entries.map(item => [item.entry.relPath, item]))
  let clock = START
  const onProgress = vi.fn()
  const readBatch = vi.fn<NonNullable<RemoteTransport['readBatch']>>().mockImplementation(async (slice) => {
    clock += 1_000
    return slice.map(({ relPath }) => {
      const item = byPath.get(relPath)!
      return { relPath, size: item.data.length, data: item.data }
    })
  })
  const manager = new RemoteMirrorManager({
    rootDir: join(root, 'mirror-throttle'),
    now: () => clock,
    onProgress,
    transportFactory: () => ({
      kind: 'ssh',
      probe: vi.fn<RemoteTransport['probe']>().mockResolvedValue({ hostname: 'alpha.test' }),
      listFiles: vi.fn<RemoteTransport['listFiles']>().mockImplementation(filter =>
        Promise.resolve(filter?.prefixes?.includes('paseo') ? entries.map(item => item.entry) : [])),
      readChunk: vi.fn<RemoteTransport['readChunk']>().mockResolvedValue(null),
      readBatch,
    }),
  })
  cleanup.push(() => manager.dispose())
  manager.configure(parseRemotePaseoConfig('alpha=user@alpha.test'))
  expect(await manager.syncHost('alpha')).toBe(true)
  expect(readBatch).toHaveBeenCalledTimes(3)
  expect(onProgress).toHaveBeenCalledTimes(2)
})
