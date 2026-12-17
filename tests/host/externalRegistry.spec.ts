import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { CONTENT_ROUTE as CLIENT_CONTENT, EXTERNAL_SOURCES_ROUTE as CLIENT_SOURCES } from '../../src/client/apiRoutes'
import { createContextActivityDefinition } from '../../src/host/activity'
import { COMMANDS_ROUTE } from '../../src/host/commandPages'
import type { Config } from '../../src/host/config'
import { DELTA_ROUTE } from '../../src/host/delta'
import { DETAIL_ROUTE } from '../../src/host/detail'
import { loadCachedExternalHeads } from '../../src/host/external/cache'
import { ExternalCorpus } from '../../src/host/external/corpus'
import { ExternalRegistry } from '../../src/host/external/registry'
import { CONTENT_ROUTE, EXTERNAL_SOURCES_ROUTE, watchExternalRoutes } from '../../src/host/external/routes'
import type { CanonicalEvent, DiscoveredExternalSession, HarnessAdapter, OrchestratorAdapter } from '../../src/host/external/types'
import { FACTS_ROUTE } from '../../src/host/facts'
import { FLEET_ROUTE } from '../../src/host/fleet'
import { HEADS_ROUTE, watchHeadsChannel } from '../../src/host/headsRoute'
import { HISTORY_ROUTE } from '../../src/host/history'
import { apply } from '../../src/host/index'
import { observeWithExternal } from '../../src/host/postRoute'
import { TIMELINE_STATE_VERSION } from '../../src/host/timeline'
import { formatExternalSessionId } from '../../src/shared/external'
import { OPEN_GATE, SKIP_GATE, connectionOf, fakeCtx, postJson, postRequest, type FakeCtx } from './helpers/ctx'
import { assertPlainJson } from './helpers/projection'

const SESSION = formatExternalSessionId('codex', 'session')
const MISSING = formatExternalSessionId('codex', 'missing')
const STUB = formatExternalSessionId('paseo', 'agent')

const REF: DiscoveredExternalSession = {
  meta: { id: SESSION, createdAt: 100, updatedAt: 1_000, fidelity: 'full', cotFidelity: 'summary' },
  ref: '/private/logs/session.jsonl',
}

const EVENTS: readonly CanonicalEvent[] = [
  { seq: 0, timestamp: 100, type: 'request/header', data: { header: { config: { model: 'model' } }, reason: 'initial' } },
  {
    seq: 1, timestamp: 200, type: 'user/message', surfaceOp: 'append',
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run the sample' }] },
  },
  {
    seq: 2, timestamp: 300, type: 'tool/call',
    data: { name: 'bash', callId: 'call', arguments: '{"command":"pwd"}' },
  },
  {
    seq: 3, timestamp: 400, type: 'tool/result', surfaceOp: 'append',
    data: { message: { role: 'tool', toolCallId: 'call', source: { kind: 'tool', callId: 'call' }, content: [{ type: 'text', text: '/workspace' }] } },
  },
  {
    seq: 4, timestamp: 500, type: 'assistant/message', surfaceOp: 'append', sourceEventSeqs: [],
    data: { message: { content: [{ type: 'text', text: 'Done' }] }, turn: 1, step: 0, usage: { inputTokens: 10, outputTokens: 5 } },
  },
  { seq: 5, timestamp: 600, type: 'external/note', data: null, ignorable: true },
]

const STAMP = { revision: 'log-1' }
const LOG = { ...STAMP, events: EVENTS }
const CONTENT = { blocks: [{ kind: 'text', text: 'hello' }, { kind: 'tool', text: 'world' }], truncated: false }
const cleanup: (() => void)[] = []

function adapterOf(sessions: readonly DiscoveredExternalSession[] = [REF]) {
  return {
    harness: 'codex',
    version: 1,
    discover: vi.fn<HarnessAdapter['discover']>().mockResolvedValue(sessions),
    stat: vi.fn<HarnessAdapter['stat']>().mockResolvedValue(STAMP),
    readEvents: vi.fn<HarnessAdapter['readEvents']>().mockResolvedValue(LOG),
    readContent: vi.fn<HarnessAdapter['readContent']>().mockResolvedValue(CONTENT),
  } satisfies HarnessAdapter
}

function setup(config?: Config, adapter = adapterOf()) {
  const registry = new ExternalRegistry(config)
  registry.register(adapter)
  cleanup.push(() => { registry.dispose() })
  return { registry, adapter }
}

async function post(fake: FakeCtx, path: string, body?: unknown): Promise<Record<string, unknown>> {
  const route = fake.routes.get(path)
  assert.ok(route?.fetch, `${path} is registered`)
  return await postJson(route, path, body)
}

afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('external session registry', () => {
  test('projects a complete V4 cold observation and keys revisions to the events actually read', async () => {
    const session = {
      ...REF,
      meta: { ...REF.meta, cwd: '/workspace', parentSession: 'parent', origin: 'side' as const, inheritedEventCount: 1 },
    }
    const { registry, adapter } = setup({ externalCodexDir: '/private/root' }, adapterOf([session]))
    const first = await registry.observe(SESSION)
    assert.ok(first)
    assert.equal(first.source, 'cold')
    assert.equal(first.cursor, 5)
    assert.match(first.revision, /^[a-f0-9]{64}$/u)
    assert.equal(first.inheritedEventCount, 1)
    assert.deepEqual(first.header, {
      id: SESSION, version: 4, createdAt: 100, isSeeded: true, cwd: '/workspace', parentSession: 'parent', origin: 'side',
    })
    assert.deepEqual(first.events, EVENTS.map(({ timestamp, ...event }) => ({ ...event, time: timestamp })))
    assertPlainJson(first.events)
    const activity = createContextActivityDefinition()
    const day = Object.values(first.events.reduce((state, event) => activity.apply(state, event as never), activity.init()).days)[0]
    expect(day).toMatchObject({ tokens: 15, requests: 1, turns: 1, toolCalls: 1, toolsMs: 100 })
    first[Symbol.dispose]()
    expect(adapter.stat).toHaveBeenCalledWith(session)
    expect(adapter.readEvents).toHaveBeenCalledWith(session)
    const same = await registry.observe(SESSION)
    assert.equal(same, first)
    expect(adapter.stat).toHaveBeenCalledTimes(2)
    expect(adapter.readEvents).toHaveBeenCalledTimes(1)
    adapter.stat.mockResolvedValue({ revision: 'log-2' })
    adapter.readEvents.mockResolvedValue({ ...LOG, revision: 'log-2' })
    const changed = await registry.observe(SESSION)
    assert.notEqual(changed?.revision, first.revision)
    expect(adapter.readEvents).toHaveBeenCalledTimes(2)
    expect(adapter.discover).toHaveBeenCalledTimes(1)
  })

  test('uses an array index cursor for sparse sequences and avoids caching a read that raced with stat', async () => {
    const { registry, adapter } = setup()
    const events = EVENTS.map(event => ({ ...event, seq: event.seq * 10 }))
    adapter.readEvents.mockResolvedValueOnce({ revision: 'changed-during-read', events })
    const raced = await registry.observe(SESSION)
    assert.equal(raced?.cursor, events.length - 1)
    assert.equal(raced?.events.at(-1)?.seq, 50)
    const stable = await registry.observe(SESSION)
    assert.notEqual(stable?.revision, raced?.revision)
    assert.equal(await registry.observe(SESSION), stable)
    expect(adapter.readEvents).toHaveBeenCalledTimes(2)
  })

  test('expires cached observations, keeps two recent logs, and clears cached observations on registration', async () => {
    vi.useFakeTimers()
    const second = { ...REF, meta: { ...REF.meta, id: formatExternalSessionId('codex', 'second') } }
    const third = { ...REF, meta: { ...REF.meta, id: formatExternalSessionId('codex', 'third') } }
    const { registry, adapter } = setup({}, adapterOf([REF, second, third]))
    const first = await registry.observe(SESSION)
    assert.ok(first)
    assert.ok(await registry.observe(second.meta.id))
    assert.equal(await registry.observe(SESSION), first)
    assert.ok(await registry.observe(third.meta.id))
    assert.equal(await registry.observe(SESSION), first)
    expect(adapter.readEvents).toHaveBeenCalledTimes(3)
    assert.ok(await registry.observe(second.meta.id))
    expect(adapter.readEvents).toHaveBeenCalledTimes(4)

    await vi.advanceTimersByTimeAsync(20_000)
    assert.ok(await registry.observe(second.meta.id))
    expect(adapter.readEvents).toHaveBeenCalledTimes(5)
    const replacement = adapterOf([second])
    registry.register(replacement)
    assert.ok(await registry.observe(second.meta.id))
    expect(replacement.readEvents).toHaveBeenCalledTimes(1)
  })

  test('evicts logs that exceed the combined byte budget and serves oversized logs uncached', async () => {
    const second = { ...REF, meta: { ...REF.meta, id: formatExternalSessionId('codex', 'second') } }
    const { registry, adapter } = setup({}, adapterOf([REF, second]))
    const events = [{ ...EVENTS[0], data: { text: 'x'.repeat(4_500_000) } }]
    adapter.readEvents.mockResolvedValue({ ...STAMP, events })
    const first = await registry.observe(SESSION)
    assert.ok(first)
    assert.ok(await registry.observe(second.meta.id))
    assert.notEqual(await registry.observe(SESSION), first)
    expect(adapter.readEvents).toHaveBeenCalledTimes(3)

    let deep: CanonicalEvent['data'] = {}
    for (let depth = 0; depth < 33; depth++) deep = { next: deep }
    const oversized = { text: 'x'.repeat(8_500_000), tail: true }
    const stamp = { revision: 'oversized' }
    adapter.stat.mockResolvedValue(stamp)
    for (const data of [oversized, deep]) {
      adapter.readEvents.mockResolvedValue({ ...stamp, events: [{ ...EVENTS[0], data }, EVENTS[1]] })
      for (let read = 0; read < 2; read++) assert.equal((await registry.observe(SESSION))?.events[0].data, data)
    }
    expect(adapter.readEvents).toHaveBeenCalledTimes(7)
  })

  test('reuses one harness scan for different sessions', async () => {
    const second = { ...REF, meta: { ...REF.meta, id: formatExternalSessionId('codex', 'second') }, ref: '/private/logs/second.jsonl' }
    const { registry, adapter } = setup({}, adapterOf([REF, second]))
    assert.equal((await registry.observe(SESSION))?.header.id, SESSION)
    assert.equal((await registry.observe(second.meta.id))?.header.id, second.meta.id)
    expect(adapter.discover).toHaveBeenCalledTimes(1)
    expect(adapter.readEvents).toHaveBeenLastCalledWith(second)
  })

  test('coalesces concurrent misses and remembers an empty scan until it expires', async () => {
    vi.useFakeTimers()
    const { registry, adapter } = setup({}, adapterOf([]))
    assert.deepEqual(await Promise.all([registry.observe(SESSION), registry.observe(MISSING)]), [null, null])
    adapter.discover.mockResolvedValue([REF])
    const ids = Array.from({ length: 64 }, (_, index) => formatExternalSessionId('codex', `missing-${index}`))
    for (const id of ids) assert.equal(await registry.observe(id), null)
    assert.equal(await registry.observe(SESSION), null)
    expect(adapter.discover).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(20_000)
    assert.ok(await registry.observe(SESSION))
    expect(adapter.discover).toHaveBeenCalledTimes(2)
  })

  test('reuses one Paseo topology scan for distinct metadata-only stubs without fabricating history or content', async () => {
    const { registry } = setup({ externalPaseoDir: '/private/paseo' })
    const second = formatExternalSessionId('paseo', 'second')
    const discoverTopology = vi.fn<OrchestratorAdapter['discoverTopology']>().mockResolvedValue({
      nodes: [
        { id: 'agent', session: { ...REF.meta, id: STUB, fidelity: 'metadata-only', cotFidelity: 'none' } },
        { id: 'second', session: { ...REF.meta, id: second, fidelity: 'metadata-only', cotFidelity: 'none' } },
        { id: 'linked', session: { ...REF.meta, id: formatExternalSessionId('paseo', 'linked') } },
        { id: 'foreign', session: { ...REF.meta, fidelity: 'metadata-only', cotFidelity: 'none' } },
      ],
      edges: [], projects: [], workspaces: [],
    })
    registry.register({ orchestrator: 'paseo', version: 2, discoverTopology })
    const [stub, other] = await Promise.all([registry.observe(STUB), registry.observe(second)])
    assert.ok(stub)
    assert.equal(stub.header.id, STUB)
    assert.equal(stub.header.isSeeded, false)
    assert.deepEqual(stub.events, [])
    assert.equal(stub.cursor, -1)
    assert.equal((await registry.observe(STUB))?.revision, stub.revision)
    assert.equal(other?.header.id, second)
    assert.equal(await registry.readContent(STUB, { seq: 0 }), null)
    expect(discoverTopology).toHaveBeenCalledExactlyOnceWith({ root: '/private/paseo' })
    assert.equal(await registry.observe('ext:paseo:linked'), null)
    assert.equal(await registry.observe('ext:claude:absent'), null)
    assert.equal(await registry.observe('ext:paseo:../local-credential'), null)
    expect(discoverTopology).toHaveBeenCalledTimes(1)
  })

  test('uses live volatile roots and enablement and invalidates refs when a root or adapter changes', async () => {
    let mode = 'on'
    let root = '  /private/first  '
    const config = { externalSources: { get: () => mode }, externalCodexDir: { get: () => root } } as unknown as Config
    const { registry, adapter } = setup(config)
    assert.deepEqual(registry.sources(), {
      enabled: true, sources: [{ source: 'codex', version: 1, enabled: true, configuredRoot: true }],
    })
    const first = await registry.observe(SESSION)
    assert.ok(first)
    root = ' \t '
    const second = await registry.observe(SESSION)
    assert.ok(second)
    assert.notEqual(first.revision, second.revision)
    assert.equal(registry.sources().sources[0].configuredRoot, false)
    expect(adapter.discover.mock.calls).toEqual([[{ root: '/private/first' }], [{ root: '' }]])
    mode = 'off'
    assert.equal(registry.sources().sources[0].enabled, false)
    assert.equal(await registry.observe(SESSION), null)
    assert.equal(await registry.readContent(SESSION, { seq: 1 }), null)
    expect(adapter.stat).toHaveBeenCalledTimes(2)
    mode = 'on'
    const replaced = adapterOf()
    registry.register({ ...replaced, version: 2 })
    assert.ok(await registry.observe(SESSION))
    expect(replaced.discover).toHaveBeenCalledExactlyOnceWith({ root: '' })
    assert.deepEqual(registry.sources({ externalSources: 'off' }), {
      enabled: false, sources: [{ source: 'codex', version: 2, enabled: false, configuredRoot: false }],
    })
  })

  test('replacing an adapter frees its index slots and preserves other sources', async () => {
    const sessions = Array.from({ length: 2_047 }, (_, index) => ({
      ...REF, meta: { ...REF.meta, id: formatExternalSessionId('codex', String(index)) },
    }))
    const { registry, adapter } = setup({}, adapterOf(sessions))
    const claudeId = formatExternalSessionId('claude', 'other')
    const claude = adapterOf([{ ...REF, meta: { ...REF.meta, id: claudeId } }])
    registry.register({ ...claude, harness: 'claude' })
    assert.ok(await registry.observe(claudeId))
    assert.ok(await registry.observe(sessions[0].meta.id))
    assert.ok(await registry.observe(sessions[1].meta.id))
    assert.equal(await registry.observe(SESSION), null)
    expect(adapter.discover).toHaveBeenCalledTimes(1)

    registry.register(adapterOf())
    assert.ok(await registry.observe(SESSION))
    assert.ok(await registry.observe(claudeId))
    expect(claude.discover).toHaveBeenCalledTimes(1)
    assert.equal(await registry.observe(sessions[0].meta.id), null)
  })

  test('retries missing or moved refs and isolates discovery, stat, and log failures', async () => {
    const { registry, adapter } = setup()
    adapter.discover.mockRejectedValueOnce(new Error('discovery failed'))
    assert.equal(await registry.observe(SESSION), null)
    assert.equal(await registry.observe(MISSING), null)
    adapter.stat.mockRejectedValueOnce(new Error('stat failed'))
    assert.equal(await registry.observe(SESSION), null)
    adapter.stat.mockResolvedValueOnce(null)
    assert.equal(await registry.observe(SESSION), null)
    expect(adapter.readEvents).not.toHaveBeenCalled()
    adapter.readEvents.mockRejectedValueOnce(new Error('read failed')).mockResolvedValueOnce(null)
    assert.equal(await registry.observe(SESSION), null)
    assert.equal(await registry.observe(SESSION), null)
    assert.ok(await registry.observe(SESSION))
    expect(adapter.discover).toHaveBeenCalledTimes(4)
  })

  test('caps the index, expires it without activity, and clears its timer on disposal', async () => {
    vi.useFakeTimers()
    const sessions = Array.from({ length: 2_049 }, (_, index) => ({
      ...REF, meta: { ...REF.meta, id: formatExternalSessionId('codex', String(index)) },
    }))
    const { registry, adapter } = setup({}, adapterOf([
      ...sessions,
      { ...REF, meta: { ...REF.meta, id: 'ext:codex:..' } },
      { ...REF, meta: { ...REF.meta, id: formatExternalSessionId('claude', 'foreign') } },
    ]))
    const claudeId = formatExternalSessionId('claude', 'older')
    const claude = adapterOf([{ ...REF, meta: { ...REF.meta, id: claudeId } }])
    registry.register({ ...claude, harness: 'claude' })
    assert.ok(await registry.observe(claudeId))
    assert.ok(await registry.observe(sessions[0].meta.id))
    assert.ok(await registry.observe(sessions[2].meta.id))
    expect(adapter.discover).toHaveBeenCalledTimes(1)
    assert.ok(await registry.observe(sessions[1].meta.id))
    expect(adapter.discover).toHaveBeenCalledTimes(2)
    assert.ok(await registry.observe(claudeId))
    expect(claude.discover).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(20_000)
    assert.equal(vi.getTimerCount(), 0)
    assert.ok(await registry.observe(sessions[0].meta.id))
    expect(adapter.discover).toHaveBeenCalledTimes(3)
    registry.dispose()
    registry.register(adapter)
    assert.deepEqual(registry.sources(), { enabled: true, sources: [] })
    assert.equal(await registry.observe(sessions[0].meta.id), null)
    assert.equal(vi.getTimerCount(), 0)
  })

  test('retries incomplete scans, refreshes cached metadata, and keys observations by ref', async () => {
    const oversized = { ...REF, meta: { ...REF.meta, id: MISSING }, ref: 'x'.repeat(5_000) }
    const { registry, adapter } = setup({}, adapterOf([REF, oversized]))
    const first = await registry.observe(SESSION)
    assert.ok(first)
    const moved = { ...REF, meta: { ...REF.meta, cwd: '/new' } }
    adapter.discover.mockResolvedValue([moved, oversized])
    assert.ok(await registry.observe(MISSING))
    const updated = await registry.observe(SESSION)
    assert.equal(updated?.header.cwd, '/new')
    assert.equal(updated?.events, first.events)
    expect(adapter.readEvents).toHaveBeenCalledTimes(2)

    adapter.discover.mockResolvedValue([{ ...moved, ref: '/private/new.jsonl' }, oversized])
    assert.ok(await registry.observe(MISSING))
    const reread = await registry.observe(SESSION)
    assert.notEqual(reread?.revision, updated?.revision)
    expect(adapter.readEvents).toHaveBeenCalledTimes(4)
    expect(adapter.discover).toHaveBeenCalledTimes(3)
    for (let read = 0; read < 2; read++) assert.equal(await registry.observe('ext:codex:absent'), null)
    expect(adapter.discover).toHaveBeenCalledTimes(5)
  })

  test('drops in-flight discovery, stat, and content when their configuration becomes invalid', async () => {
    const config: Config = {}
    const { registry, adapter } = setup(config)
    adapter.discover.mockImplementationOnce(() => {
      config.externalCodexDir = '/new-root'
      return Promise.resolve([REF])
    })
    assert.equal(await registry.observe(SESSION), null)
    adapter.stat.mockImplementationOnce(() => {
      config.externalSources = 'off'
      return Promise.resolve(STAMP)
    })
    assert.equal(await registry.observe(SESSION), null)
    expect(adapter.readEvents).not.toHaveBeenCalled()
    config.externalSources = 'on'
    adapter.readContent.mockImplementationOnce(() => {
      registry.dispose()
      return Promise.resolve(CONTENT)
    })
    assert.equal(await registry.readContent(SESSION, { seq: 1 }), null)
  })

  test('drops a pending log or cached lookup when the adapter is replaced', async () => {
    const { registry, adapter } = setup()
    const next = adapterOf()
    adapter.readEvents.mockImplementationOnce(() => {
      registry.register(next)
      return Promise.resolve(LOG)
    })
    assert.equal(await registry.observe(SESSION), null)
    assert.ok(await registry.observe(SESSION))
    const observed = registry.observe(SESSION)
    const content = registry.readContent(SESSION, { seq: 1 })
    registry.dispose()
    assert.equal(await observed, null)
    assert.equal(await content, null)
  })

  test('preserves an indexed ref if an older concurrent read reports it missing', async () => {
    const { registry, adapter } = setup()
    adapter.readEvents.mockResolvedValueOnce(null)
    const [first, second] = await Promise.all([registry.observe(SESSION), registry.observe(SESSION)])
    assert.equal(first, null)
    assert.ok(second)
    assert.ok(await registry.observe(SESSION))
    expect(adapter.discover).toHaveBeenCalledTimes(1)
  })

  test('applies a whole-response character budget and retains upstream truncation', async () => {
    const { registry, adapter } = setup()
    assert.deepEqual(await registry.readContent(SESSION, { seq: 1, maxChars: 7 }), {
      blocks: [{ kind: 'text', text: 'hello' }, { kind: 'tool', text: 'wo' }], truncated: true,
    })
    assert.deepEqual(await registry.readContent(SESSION, { seq: 1, maxChars: 5 }), {
      blocks: [{ kind: 'text', text: 'hello' }], truncated: true,
    })
    assert.deepEqual(await registry.readContent(SESSION, { seq: 1, maxChars: 10 }), CONTENT)
    adapter.readContent.mockResolvedValueOnce({ ...CONTENT, truncated: true })
    assert.deepEqual(await registry.readContent(SESSION, { nodeId: 'message' }), { ...CONTENT, truncated: true })
    expect(adapter.readContent).toHaveBeenLastCalledWith(REF, { nodeId: 'message', maxChars: 16_384 })
    await registry.readContent(SESSION, { seq: 1, maxChars: Number.MAX_SAFE_INTEGER })
    expect(adapter.readContent).toHaveBeenLastCalledWith(REF, { seq: 1, maxChars: 65_536 })
    await registry.readContent(SESSION, { seq: 1, maxChars: -1 })
    expect(adapter.readContent).toHaveBeenLastCalledWith(REF, { seq: 1, maxChars: 16_384 })
    await registry.readContent(SESSION, { seq: 1, maxChars: 1.5 })
    expect(adapter.readContent).toHaveBeenLastCalledWith(REF, { seq: 1, maxChars: 16_384 })
    adapter.readContent.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('unreadable node'))
    assert.equal(await registry.readContent(SESSION, { seq: 2 }), null)
    assert.equal(await registry.readContent(SESSION, { seq: 3 }), null)
  })
})

describe('external routes', () => {
  test('registers POST routes with browser-relative counterparts and keeps root paths on the host', async () => {
    const config: Config = { externalCodexDir: '/private/configured/root' }
    const { registry, adapter } = setup(config)
    const fake = fakeCtx({ connection: connectionOf() })
    cleanup.push(fake.dispose)
    watchExternalRoutes(fake.ctx, registry, OPEN_GATE, config)
    for (const [host, client] of [[CONTENT_ROUTE, CLIENT_CONTENT], [EXTERNAL_SOURCES_ROUTE, CLIENT_SOURCES]]) {
      assert.equal(host, `/${client}`)
      assert.deepEqual(fake.routes.get(host)?.methods, ['POST'])
    }
    const response = await fake.routes.get(EXTERNAL_SOURCES_ROUTE)!.fetch!(postRequest(EXTERNAL_SOURCES_ROUTE))
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await response.json(), {
      ok: true, value: { enabled: true, sources: [{ source: 'codex', version: 1, enabled: true, configuredRoot: true }] },
    })
    expect(adapter.discover).not.toHaveBeenCalled()
    config.externalSources = 'off'
    expect(await post(fake, EXTERNAL_SOURCES_ROUTE)).toMatchObject({ value: { enabled: false, sources: [{ enabled: false }] } })
  })

  test('validates body fields and admits a single selector through the shared gate', async () => {
    const { registry, adapter } = setup()
    const fake = fakeCtx({ connection: connectionOf() })
    cleanup.push(fake.dispose)
    watchExternalRoutes(fake.ctx, registry, OPEN_GATE, {})
    for (const body of [
      '{', 'null', [], {}, { sessionId: 's1', seq: 1 }, { sessionId: 'ext:codex:../key', nodeId: 'x' }, { sessionId: SESSION },
      ...['1', -1, 1.5].map(seq => ({ sessionId: SESSION, seq })),
      ...[1, ' ', 'line\nbreak', 'x'.repeat(513)].map(nodeId => ({ sessionId: SESSION, nodeId })),
      ...['1', 0, 1.5].map(maxChars => ({ sessionId: SESSION, seq: 1, maxChars })),
    ]) {
      expect(await post(fake, CONTENT_ROUTE, body)).toMatchObject({ ok: false, error: { code: 'dsh-context/bad-request' } })
    }
    expect(adapter.readContent).not.toHaveBeenCalled()
    assert.deepEqual(await post(fake, CONTENT_ROUTE, { sessionId: MISSING, seq: 0 }), { ok: true, value: null })
    assert.deepEqual(await post(fake, CONTENT_ROUTE, { sessionId: SESSION, nodeId: 'user-1' }), { ok: true, value: CONTENT })
    assert.deepEqual(await post(fake, CONTENT_ROUTE, { sessionId: SESSION, seq: 0, nodeId: 'user-1', maxChars: 2 }), {
      ok: true, value: { blocks: [{ kind: 'text', text: 'he' }], truncated: true },
    })
    const skipped = fakeCtx({ connection: connectionOf() })
    cleanup.push(skipped.dispose)
    watchExternalRoutes(skipped.ctx, registry, SKIP_GATE, {})
    assert.deepEqual(await post(skipped, CONTENT_ROUTE, { sessionId: SESSION, seq: 0 }), { ok: true, value: null })
    expect(adapter.readContent).toHaveBeenCalledTimes(2)
  })
})

describe('external observation dispatch', () => {
  test('returns the exact native promise, receiver and options and isolates external ids from the native service', async () => {
    const { registry } = setup()
    const native = Promise.resolve({ source: 'live' })
    const requestOptions = { projectionMode: 'none' }
    const get = vi.fn(function(this: unknown, id: string, options: unknown): Promise<unknown> {
      assert.equal(this, query)
      assert.equal(id, 'native')
      assert.equal(options, requestOptions)
      return native
    })
    const query = { observeSession: get }
    const observe = observeWithExternal(fakeCtx({ sessionQuery: query }).ctx, registry)
    assert.equal(observe('native', requestOptions), native)
    assert.equal(await observe(MISSING, requestOptions), null)
    assert.ok(await observe(SESSION, requestOptions))
    expect(get).toHaveBeenCalledTimes(1)
    const withoutNative = observeWithExternal(fakeCtx({}).ctx, registry)
    assert.equal(await withoutNative('native', requestOptions), null)
    assert.ok(await withoutNative(SESSION, requestOptions))
  })

  test('folds through every mounted host route without consulting native session storage', async () => {
    const adapter = adapterOf()
    const sources = ExternalRegistry.prototype.sources
    vi.spyOn(ExternalRegistry.prototype, 'sources').mockImplementationOnce(function(this: ExternalRegistry, config) {
      this.register(adapter)
      return sources.call(this, config)
    })
    const dispose = vi.spyOn(ExternalRegistry.prototype, 'dispose')
    const get = vi.fn(() => undefined)
    const listSessions = vi.fn(() => Promise.resolve([]))
    const observeSession = vi.fn(() => Promise.resolve(null))
    const stat = vi.fn(() => Promise.reject(new Error('native stat')))
    const open = vi.fn(() => Promise.reject(new Error('native open')))
    const cachedSnapshot = vi.fn(() => { throw new Error('native projection cache') })
    const projections = { register: vi.fn(), snapshot: vi.fn() }
    const fake = fakeCtx({
      connection: connectionOf(), sessions: { get }, sessionQuery: { listSessions, observeSession },
      sessionPersistence: { stat, open }, sessionProjectionCache: { cachedSnapshot }, sessionProjections: projections,
    }, { sessionProjections: projections })
    cleanup.push(fake.dispose)
    Object.assign(fake.ctx, { fiber: { name: 'dsh-context' } })
    apply(fake.ctx, {
      externalClaudeDir: '/missing/claude',
      externalCodexDir: '/missing/codex',
      externalAntigravityDir: '/missing/antigravity',
      externalPaseoDir: '/missing/paseo',
    })
    expect(await post(fake, EXTERNAL_SOURCES_ROUTE)).toMatchObject({
      value: { sources: [{ source: 'claude' }, { source: 'codex' }, { source: 'antigravity' }, { source: 'paseo' }] },
    })
    assert.equal(TIMELINE_STATE_VERSION, 48)
    const sessionId = SESSION
    expect(await post(fake, DETAIL_ROUTE, { sessionId })).toMatchObject({
      ok: true, value: { head: { model: 'model' }, requests: [{ seq: 4, time: 500 }] },
    })
    expect(await post(fake, FACTS_ROUTE, { sessionId, parts: ['nodes', 'stats'] })).toMatchObject({
      ok: true, value: { live: false, parts: { nodes: { nodes: expect.arrayContaining([{ seq: 1, time: 200, cat: 'user', tokens: expect.any(Number), text: 'Run the sample' }]) } } },
    })
    expect(await post(fake, DELTA_ROUTE, { sessionId, seq: 5, baseSeq: 2 })).toMatchObject({
      ok: true, value: { added: expect.arrayContaining([expect.objectContaining({ seq: 4 })]) },
    })
    expect(await post(fake, HISTORY_ROUTE, { sessionId, part: 'requests' })).toMatchObject({
      ok: true, value: { live: false, total: 1, rows: [{ seq: 4, time: 500 }] },
    })
    expect(await post(fake, COMMANDS_ROUTE, { sessionId })).toMatchObject({
      ok: true, value: { total: 1, commands: [{ seq: 2, cmd: 'pwd', resultSeq: 3 }] },
    })
    expect(await post(fake, HEADS_ROUTE, { ids: [sessionId, MISSING] })).toMatchObject({
      ok: true, value: { [SESSION]: { asOfSeq: 5, head: { model: 'model' } } },
    })
    assert.deepEqual(await post(fake, HEADS_ROUTE, { ids: [MISSING] }), { ok: true, value: {} })
    expect(await post(fake, FLEET_ROUTE, { sessionId, summary: true })).toMatchObject({
      ok: true, value: { rootId: SESSION, rootCreatedAt: 100, detail: { initialPrompt: 'Run the sample' } },
    })
    expect(await post(fake, FLEET_ROUTE, { batch: { ids: [SESSION], rootId: SESSION } })).toMatchObject({
      ok: true, value: { rows: { [SESSION]: { initialPrompt: 'Run the sample' } }, missing: [] },
    })
    expect(await post(fake, FLEET_ROUTE, { sessionId, full: true })).toMatchObject({
      ok: true, value: { lastReply: { text: 'Done' } },
    })
    adapter.stat.mockResolvedValueOnce(null)
    assert.deepEqual(await post(fake, HISTORY_ROUTE, { sessionId, part: 'requests' }), { ok: true, value: null })
    const unsafeId = 'ext:codex:../key'
    const unsafe = { sessionId: unsafeId, seq: 5, baseSeq: 2, part: 'requests', ids: [unsafeId], batch: { ids: [unsafeId] } }
    for (const path of [DETAIL_ROUTE, FACTS_ROUTE, DELTA_ROUTE, HISTORY_ROUTE, COMMANDS_ROUTE, HEADS_ROUTE, FLEET_ROUTE]) {
      expect(await post(fake, path, unsafe)).toMatchObject({ ok: false, error: { code: 'dsh-context/bad-request' } })
    }
    for (const native of [get, listSessions, observeSession, stat, open, cachedSnapshot, projections.snapshot]) {
      expect(native).not.toHaveBeenCalled()
    }
    assert.deepEqual(await post(fake, DETAIL_ROUTE, { sessionId: 'native' }), { ok: true, value: null })
    expect(observeSession).toHaveBeenCalledExactlyOnceWith('native', { projectionMode: 'none' })
    fake.dispose()
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  test('ExternalCorpus.headOf serves warm materialized external heads and headsRoute skips batch prepare', async () => {
    await mkdir('.tmp', { recursive: true })
    const scratch = await mkdtemp(resolve('.tmp', 'external-heads-'))
    vi.stubEnv('DSH_HOME', scratch)
    const adapter = adapterOf()
    const paseo: OrchestratorAdapter = {
      orchestrator: 'paseo', version: 1,
      discoverTopology: vi.fn(async () => ({
        projects: [], workspaces: [], edges: [],
        nodes: [{ id: 'agent', session: { id: STUB, createdAt: 100, updatedAt: 1_000, fidelity: 'metadata-only' as const, cotFidelity: 'none' as const } }],
      })),
    }
    const registry = new ExternalRegistry({})
    registry.register(adapter)
    registry.register(paseo)
    const corpus = new ExternalCorpus(registry, OPEN_GATE, {}, () => undefined)
    try {
      expect(corpus.headOf(SESSION)).toBeUndefined()
      await corpus.read()
      await vi.waitFor(() => { expect(corpus.headOf(SESSION)?.materialization).toBeDefined() })
      expect(corpus.headOf(STUB)).toBeUndefined()
      const prepare = vi.fn(async () => {})
      const observe = vi.fn(async () => null)
      const fake = fakeCtx({
        connection: connectionOf(),
        sessionQuery: { listSessions: async () => [] },
        sessions: { get: () => undefined },
        sessionProjectionCache: { cachedSnapshot: () => undefined },
        sessionProjections: { snapshot: () => undefined },
      })
      watchHeadsChannel(fake.ctx, {
        coldReads: OPEN_GATE,
        externalHead: id => corpus.headOf(id),
        observe: () => Object.assign(observe, { prepare }),
      })
      expect(await post(fake, HEADS_ROUTE, { ids: [SESSION, MISSING] })).toMatchObject({
        ok: true, value: { [SESSION]: { asOfSeq: 5, head: { model: 'model' } } },
      })
      expect(prepare).not.toHaveBeenCalled()
      expect(observe).toHaveBeenCalledTimes(1)
      expect(await post(fake, HEADS_ROUTE, { ids: [MISSING] })).toEqual({ ok: true, value: {} })
      expect(prepare).toHaveBeenCalledExactlyOnceWith(MISSING)
      const now = Date.now()
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 25_000)
      expect(corpus.headOf(SESSION)).toBeUndefined()
      clock.mockRestore()
      expect(corpus.headOf(SESSION)?.materialization).toBeDefined()
      await vi.waitFor(async () => {
        expect([...(await loadCachedExternalHeads(new Set([SESSION]))).keys()]).toEqual([SESSION])
      })
      expect(await corpus.cachedHeads(new Set([SESSION]))).toEqual(new Map())
      registry.noteRemoteChange()
      expect(corpus.headOf(SESSION)).toBeUndefined()

      expect(await loadCachedExternalHeads(new Set(['native-only']))).toEqual(new Map())
      const wideIds = new Set([
        'native-only',
        SESSION,
        MISSING,
        ...Array.from({ length: 65 }, (_, i) => formatExternalSessionId('codex', `extra-${i}`)),
      ])
      const diskHits = await corpus.cachedHeads(wideIds)
      expect([...diskHits.keys()]).toEqual([SESSION])
      const cachedOnly = fakeCtx({
        connection: connectionOf(),
        sessionQuery: { listSessions: async () => [] },
        sessions: { get: () => undefined },
        sessionProjectionCache: { cachedSnapshot: () => undefined },
        sessionProjections: { snapshot: () => undefined },
      })
      observe.mockClear()
      watchHeadsChannel(cachedOnly.ctx, {
        coldReads: OPEN_GATE,
        externalHead: id => corpus.headOf(id),
        cachedExternalHeads: ids => corpus.cachedHeads(ids),
        observe: () => Object.assign(observe, { prepare }),
      })
      expect(await post(cachedOnly, HEADS_ROUTE, { ids: [SESSION, MISSING] })).toMatchObject({
        ok: true, value: { [SESSION]: { asOfSeq: 5, head: { model: 'model' } } },
      })
      expect(observe).toHaveBeenCalledTimes(1)

      const failingCache = fakeCtx({
        connection: connectionOf(),
        sessionQuery: { listSessions: async () => [] },
        sessions: { get: () => undefined },
        sessionProjectionCache: { cachedSnapshot: () => undefined },
        sessionProjections: { snapshot: () => undefined },
      })
      watchHeadsChannel(failingCache.ctx, {
        coldReads: OPEN_GATE,
        externalHead: () => undefined,
        cachedExternalHeads: () => Promise.reject(new Error('disk error')),
        observe: () => Object.assign(observe, { prepare }),
      })
      expect(await post(failingCache, HEADS_ROUTE, { ids: [MISSING] })).toEqual({ ok: true, value: {} })

      const disabled = new ExternalCorpus(new ExternalRegistry({ externalSources: 'off' }), OPEN_GATE, { externalSources: 'off' }, () => undefined)
      expect(await disabled.cachedHeads(new Set([SESSION]))).toEqual(new Map())
      disabled.dispose()
      corpus.dispose()
      expect(await corpus.cachedHeads(new Set([SESSION]))).toEqual(new Map())
    } finally {
      corpus.dispose()
      registry.dispose()
      vi.unstubAllEnvs()
      await rm(scratch, { force: true, recursive: true })
    }
  })
})
