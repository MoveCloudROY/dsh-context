import assert from 'node:assert/strict'
import { constants } from 'node:fs'
import { appendFile, link, lstat, mkdir, mkdtemp, open, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createContextActivityDefinition } from '../../src/host/activity'
import { createCodexAdapter } from '../../src/host/external/codex'
import type { CanonicalEvent, DiscoveredExternalSession } from '../../src/host/external/types'
import { createContextHeadersDefinition } from '../../src/host/headers'
import { assertPlainJson, driveTimeline } from './helpers/projection'

vi.mock('node:fs', async () => {
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
  return { ...fs, constants: { ...fs.constants } }
})

vi.mock('node:fs/promises', async () => {
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  return { ...fs, lstat: vi.fn(fs.lstat), open: vi.fn(fs.open) }
})

const DATE = '2026-10-03T01:02:03.000Z'
const START = Date.parse(DATE)
const NATIVE_ID = '01988cce-b775-7781-8013-ba66f6af3f06'
const ROLLOUT = 'sessions/2026/10/03/rollout-main.jsonl'
const ARCHIVE = 'archived_sessions/any-name.jsonl'
const adapter = createCodexAdapter()
let root: string

function row(type: string, payload: unknown, offset = 0) {
  return JSON.stringify({ timestamp: new Date(START + offset).toISOString(), type, payload })
}

function meta(extra: Record<string, unknown> = {}) {
  return row('session_meta', { id: NATIVE_ID, timestamp: DATE, cwd: '/workspace', ...extra })
}

function item(type: string, payload: Record<string, unknown>, offset = 0) {
  return row('response_item', { type, ...payload }, offset)
}

function message(role: string, text: string, offset = 0) {
  return item('message', { role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] }, offset)
}

function event(type: string, payload: Record<string, unknown> = {}, offset = 0) {
  return row('event_msg', { type, ...payload }, offset)
}

function counts(input_tokens: number, cached_input_tokens: number, output_tokens: number, reasoning_output_tokens: number) {
  return { input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens, total_tokens: input_tokens + output_tokens }
}

function durable(id: string, usage: unknown, total?: unknown, offset = 0) {
  return row('token_usage_record', { response_id: id, usage, thread_token_usage: total }, offset)
}

function legacy(usage: unknown, total?: unknown, offset = 0) {
  return event('token_count', { info: { last_token_usage: usage, total_token_usage: total } }, offset)
}

async function write(path: string, ...lines: string[]): Promise<string> {
  const full = join(root, path)
  await mkdir(dirname(full), { recursive: true })
  await writeFile(full, lines.join('\n'))
  return full
}

async function discover(): Promise<DiscoveredExternalSession> {
  const [session] = await adapter.discover({ root })
  assert.ok(session)
  return session
}

async function read(session?: DiscoveredExternalSession): Promise<readonly CanonicalEvent[]> {
  const log = await adapter.readEvents(session ?? await discover())
  assert.ok(log)
  return assertPlainJson(log.events)
}

function eventOf(events: readonly CanonicalEvent[], type: string) {
  const match = events.find(candidate => candidate.type === type)
  assert.ok(match)
  return match
}

beforeEach(async () => {
  const tmp = resolve('.tmp')
  await mkdir(tmp, { recursive: true })
  root = await mkdtemp(join(tmp, 'external-codex-'))
})

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

test('discovers only live and archived rollout files and selects the newest copy of a session', async () => {
  const first = await write(ROLLOUT, meta({ title: 'Run tests' }))
  await utimes(first, new Date(START + 10), new Date(START + 10))
  const archive = await write(ARCHIVE, meta({ title: undefined, thread_name: 'Archived run' }))
  await utimes(archive, new Date(START + 20), new Date(START + 20))
  const oldArchive = await write('archived_sessions/older.jsonl', meta())
  await utimes(oldArchive, new Date(START + 5), new Date(START + 5))
  const other = await write('sessions/2026/12/25/rollout-other.jsonl', 'null', '{bad', meta({
    id: undefined, session_id: 'other', cwd: undefined, timestamp: 'bad date',
  }))
  await write('sessions/2026/13/03/rollout-extra.jsonl', meta({ id: 'wrong-month' }))
  await write('sessions/2026/10/00/rollout-extra.jsonl', meta({ id: 'wrong-day' }))
  await write('sessions/2026/10/03/not-rollout.jsonl', meta({ id: 'wrong-name' }))
  await write('sessions/2026/10/03/rollout-unrelated.jsonl', row('session_meta', { id: '../escape' }))
  await write('sessions/2026/10/03/rollout-empty.jsonl')
  await write('sessions/2026/10/03/rollout-no-meta.jsonl', message('user', 'Unrelated log'), row('session_meta', {}))
  await write('archived_sessions/auth.jsonl', meta({ id: 'auth' }))
  await write('archived_sessions/AUTH-backup.jsonl', meta({ id: 'auth-backup' }))
  await write('archived_sessions/archive.txt', meta({ id: 'wrong-extension' }))
  await write('auth.json', meta({ id: 'auth-root' }))
  expect(adapter).toMatchObject({ harness: 'codex', version: 2 })
  expect(await adapter.discover({ root: ` ${root} ` })).toEqual(expect.arrayContaining([
    { ref: archive, meta: {
      id: `ext:codex:${NATIVE_ID}`, createdAt: START, updatedAt: START + 20,
      cwd: '/workspace', title: 'Archived run', fidelity: 'full', cotFidelity: 'summary',
    } },
    { ref: other, meta: {
      id: 'ext:codex:other', createdAt: START, updatedAt: expect.any(Number), fidelity: 'full', cotFidelity: 'summary',
    } },
  ]))
  expect(await adapter.discover({ root })).toHaveLength(2)
  expect(vi.mocked(open).mock.calls.map(([path]) => path)).not.toContain(join(root, 'archived_sessions/auth.jsonl'))
  vi.stubEnv('HOME', root)
  vi.stubEnv('USERPROFILE', root)
  await write('.codex/sessions/2026/10/03/rollout-default.jsonl', meta({ id: 'default' }))
  expect((await adapter.discover({ root: '' })).map(session => session.meta.id)).toEqual(['ext:codex:default'])
})

test('skips symlinks, hard links, missing roots, invalid references and stale session identities', async () => {
  expect(await adapter.discover({ root })).toEqual([])
  expect(await adapter.discover({ root: join(root, 'missing') })).toEqual([])
  const file = await write(ROLLOUT, meta())
  const session = await discover()
  const auth = await write('auth.json', meta({ id: 'credentials' }))
  await mkdir(join(root, 'archived_sessions'))
  const archiveLink = join(root, 'archived_sessions/linked.jsonl')
  const archiveHardLink = join(root, 'archived_sessions/hard-link.jsonl')
  await symlink(auth, archiveLink)
  await link(auth, archiveHardLink)
  await symlink(join(root, 'sessions/2026/10/03'), join(root, 'sessions/2026/10/04'), 'dir')
  const invalid = [
    auth, archiveLink, archiveHardLink, ROLLOUT, join(root, 'archived_sessions/auth-extra.jsonl'),
    join(root, 'sessions/2026/10/04/rollout-main.jsonl'), join(root, 'archived_sessions/missing.jsonl'),
  ]
  expect(await adapter.discover({ root })).toEqual([session])
  for (const ref of invalid) {
    const forged = { ...session, ref }
    expect(await adapter.stat(forged)).toBeNull()
    expect(await adapter.readEvents(forged)).toBeNull()
    expect(await adapter.readContent(forged, { seq: 0, maxChars: 20 })).toBeNull()
  }
  await writeFile(file, meta({ id: 'replacement' }))
  expect(await adapter.readEvents(session)).toBeNull()
  await rm(file)
  expect(await adapter.stat(session)).toBeNull()
  expect(await adapter.readEvents(session)).toBeNull()
})

test('resolves aliases of the configured root and its ancestors before scanning', async () => {
  const live = await write('actual/logs/' + ROLLOUT, meta())
  const archive = await write('actual/logs/' + ARCHIVE, meta({ id: 'another' }))
  const rootAlias = join(root, 'root-alias')
  const ancestorAlias = join(root, 'ancestor-alias')
  await symlink(join(root, 'actual/logs'), rootAlias, 'junction')
  await symlink(join(root, 'actual'), ancestorAlias, 'junction')
  const paths = [await realpath(live), await realpath(archive)]
  for (const alias of [rootAlias, join(ancestorAlias, 'logs')]) {
    const sessions = await adapter.discover({ root: alias })
    expect(sessions.map(session => session.ref)).toEqual(paths)
    for (const session of sessions) {
      expect(await adapter.stat(session)).not.toBeNull()
      expect(await adapter.readEvents(session)).not.toBeNull()
    }
  }
})

test('uses portable read flags and integer file times when rollout metadata has no timestamp', async () => {
  const path = await write(ROLLOUT, JSON.stringify({ type: 'session_meta', payload: { id: NATIVE_ID } }))
  await utimes(path, START / 1_000 + 1.1234, START / 1_000 + 1.1234)
  const mtime = Math.trunc((await lstat(path)).mtimeMs)
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  const flags: Partial<typeof constants> = constants
  const { O_NOFOLLOW, O_NONBLOCK } = flags
  Object.assign(flags, { O_NOFOLLOW: undefined, O_NONBLOCK: undefined })
  try {
    for (const [birthtimeMs, createdAt] of [[START + 0.75, START], [0, mtime], [-1, mtime]]) {
      vi.mocked(open).mockImplementationOnce(async (...args) => {
        const handle = await fs.open(...args)
        const stats = await handle.stat()
        stats.birthtimeMs = birthtimeMs
        vi.spyOn(handle, 'stat').mockResolvedValueOnce(stats)
        return handle
      })
      expect((await discover()).meta).toMatchObject({ createdAt, updatedAt: mtime })
      expect(open).toHaveBeenLastCalledWith(await realpath(path), constants.O_RDONLY)
    }
  } finally {
    Object.assign(flags, { O_NOFOLLOW, O_NONBLOCK })
  }
})

test('folds real Codex shapes through the timeline, activity and headers projections', async () => {
  const u1 = { ...counts(100, 55, 10, 4), cache_write_input_tokens: 5 }
  const u2 = counts(200, 100, 20, 0)
  const total2 = { ...counts(300, 155, 30, 4), cache_write_input_tokens: 5 }
  const path = await write(ROLLOUT,
    meta({ base_instructions: { text: 'System instructions' }, model_provider: 'openai', context_window: 50_000 }),
    event('task_started', { turn_id: 'turn-one', model_context_window: 50_000 }, 10),
    item('additional_tools', { tools: [
      { type: 'namespace', name: 'tools', tools: [{ type: 'function', name: 'report', parameters: { type: 'object' } }] },
      { type: 'custom', name: 'apply_patch', format: { type: 'text' } },
    ] }, 20),
    message('developer', 'Repository instructions', 30),
    message('user', '<environment_context>Workspace settings</environment_context>', 40),
    message('user', 'Run the sample', 50),
    row('turn_context', { turn_id: 'turn-one', model: 'gpt-5.4', effort: 'high' }, 55),
    item('reasoning', {
      summary: [{ type: 'summary_text', text: 'Reasoning summary' }, { type: 'reasoning_text', text: 'Do not copy' }],
      encrypted_content: 'CIPHERTEXT',
    }, 60),
    item('function_call', { call_id: 'call-1', name: 'exec_command', arguments: '{"cmd":"pwd","workdir":"/workspace"}' }, 70),
    durable('response-one', u1, u1, 75),
    item('function_call_output', { call_id: 'call-1', output: 'Chunk ID: 123\nWall time: 0 seconds\nProcess exited with code 2\nOutput:\nfailed' }, 85),
    legacy(u1, u1, 90),
    item('function_call', { call_id: 'call-2', name: 'view_image', arguments: '{"path":"/workspace/screenshot.png"}' }, 95),
    item('function_call', { call_id: 'call-3', name: 'report', namespace: 'tools', arguments: '{}' }, 96),
    item('function_call_output', { call_id: 'call-2', output: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] }, 97),
    item('function_call_output', { call_id: 'call-3', output: { content: [{ type: 'text', text: 'error' }], success: false } }, 98),
    legacy(u2, total2, 100),
    durable('response-two', u2, total2, 105),
    durable('response-one', u1, u1, 110),
    item('reasoning', { summary: [], encrypted_content: 'MORE_CIPHERTEXT' }, 120),
    message('assistant', 'The sample finished.', 125),
    event('task_complete', { turn_id: 'turn-one' }, 130),
  )
  const session = await discover()
  expect(session.ref).toBe(path)
  const log = await adapter.readEvents(session)
  assert.ok(log)
  expect(await adapter.stat(session)).toEqual({ revision: log.revision })
  expect(log.events.map(entry => entry.seq)).toEqual(log.events.map((_, index) => index))
  expect(JSON.stringify(assertPlainJson(log.events))).not.toMatch(/CIPHERTEXT|Do not copy|data:image/u)
  const assistants = log.events.filter(entry => entry.type === 'assistant/message')
  expect(assistants).toHaveLength(3)
  expect(assistants.map(entry => entry.data)).toMatchObject([
    {
      turn: 1, step: 0, message: { content: [{ type: 'reasoning', text: 'Reasoning summary' }, { type: 'tool-call', name: 'bash' }] },
      usage: { inputTokens: 40, cacheReadTokens: 55, cacheWriteTokens: 5, outputTokens: 10, reasoningTokens: 4 },
    },
    { turn: 1, step: 1, usage: { inputTokens: 100, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 20 } },
    { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'The sample finished.' }] } },
  ])
  const native = log.events.map(({ timestamp, ...entry }) => ({ ...entry, time: timestamp, data: entry.data as Record<string, unknown> }))
  const { view } = driveTimeline(native)
  expect(view).toMatchObject({
    model: 'gpt-5.4', provider: 'openai', contextWindow: 50_000, humanInputs: 1,
    counts: { turns: 1, steps: 3, injects: 2 },
    commands: [{ cmd: 'pwd', cwd: '/workspace', status: 'failed', exit: 2 }],
    fileOps: [{ path: '/workspace/screenshot.png', kind: 'read' }],
  })
  const activity = createContextActivityDefinition()
  const state = native.reduce((current, entry) => activity.apply(current, entry as never), activity.init())
  expect(Object.values(state.days)[0]).toMatchObject({
    tokens: 330, requests: 3, turns: 1, toolCalls: 3, wallMs: 120,
    cmds: { pwd: { n: 1 } },
    tools: { bash: { n: 1 }, read_image: { n: 1 }, 'tools.report': { n: 1 } },
    cost: { openai: { 'gpt-5.4': expect.any(Object) } },
  })
  const headers = createContextHeadersDefinition()
  const headerState = native.reduce((current, entry) => headers.apply(current, entry as never), headers.init())
  expect(headerState.headers.at(-1)?.tools.map(tool => tool.name)).toEqual(['tools.report', 'apply_patch'])
  expect(await adapter.readContent(session, { seq: eventOf(log.events, 'tool/call').seq, maxChars: 1_000 })).toEqual({
    blocks: [{ kind: 'tool-call', text: '{"cmd":"pwd","workdir":"/workspace"}' }], truncated: false,
  })
  expect(await adapter.readContent(session, { seq: eventOf(log.events, 'tool/result').seq, maxChars: 1_000 })).toEqual({
    blocks: [{ kind: 'text', text: 'Chunk ID: 123\nWall time: 0 seconds\nProcess exited with code 2\nOutput:\nfailed' }], truncated: false,
  })
})

test('keeps distinct requests with the same usage and deduplicates mirrors on different cumulative baselines', async () => {
  const usage = counts(10, 1, 2, 1)
  await write(ROLLOUT,
    meta(),
    event('token_count', { info: null }),
    durable('bad', { input_tokens: -1, output_tokens: 2.5 }),
    durable('first', usage),
    legacy(usage),
    durable('second', usage),
    legacy(usage),
    durable('first', usage),
    legacy(usage, usage),
    legacy(usage, usage),
    legacy(usage, counts(20, 2, 4, 2)),
    event('task_started', { turn_id: 'second-turn' }),
    event('token_count', { info: { response_id: 'first', last_token_usage: usage } }),
    legacy(usage),
    event('task_complete'),
    event('task_started', { turn_id: 'third-turn' }),
    message('assistant', 'Resumed request'),
    durable('resumed', usage, counts(150, 12, 24, 12)),
    legacy(usage, counts(19, 2, 3, 2)),
    event('task_complete'),
  )
  const events = await read()
  expect(events.filter(entry => entry.type === 'assistant/message')).toHaveLength(6)
})

test('orders assistant content before queued calls and attaches late usage to the completed request', async () => {
  const usage = counts(24, 4, 8, 3)
  await write(ROLLOUT,
    meta(),
    event('task_started', { turn_id: 'first' }, 10),
    row('turn_context', { turn_id: 'first', model: 'gpt-5.4' }, 20),
    item('function_call', { call_id: 'call-1', name: 'exec_command', arguments: '{"cmd":"pwd"}' }, 30),
    message('assistant', 'Checking the directory', 40),
    item('function_call_output', { call_id: 'call-1', output: '/workspace' }, 45),
    event('task_complete', { turn_id: 'first' }, 50),
    legacy(usage, usage, 55),
    legacy(usage, counts(48, 8, 16, 6), 60),
    event('task_started', { turn_id: 'second' }, 65),
    legacy(usage, counts(72, 12, 24, 9), 70),
  )
  const events = await read()
  for (const { data } of events.filter(entry => entry.type === 'request/header')) {
    expect(data).toMatchObject({ header: { config: expect.any(Object) } })
    expect(data).not.toHaveProperty('header.tools')
  }
  const assistants = events.filter(entry => entry.type === 'assistant/message')
  expect(assistants).toMatchObject([
    { timestamp: START + 40, data: {
      message: { content: [{ type: 'tool-call', id: 'call-1' }, { type: 'text', text: 'Checking the directory' }] },
      usage: { inputTokens: 20, outputTokens: 8, reasoningTokens: 3 },
    } },
    { timestamp: START + 70, data: { turn: 2, message: { content: [] }, usage: { inputTokens: 20, outputTokens: 8 } } },
  ])
  expect(assistants[0].data).not.toHaveProperty('message.content.0.callId')
  expect(eventOf(events, 'tool/call')).toMatchObject({ timestamp: START + 40, data: { callId: 'call-1' } })
  expect(events.map(entry => entry.timestamp)).toEqual(events.map(entry => entry.timestamp).sort((a, b) => a - b))
})

test('reads only the matched node and clips full text across its blocks', async () => {
  const long = 'a'.repeat(160_000) + ' End'
  await write(ROLLOUT,
    meta({ base_instructions: 'Rules' }),
    row('turn_context', { turn_id: 'one', model: 'model' }),
    message('user', 'Start here'),
    item('reasoning', { summary: 'Brief' }),
    item('custom_tool_call', { call_id: 'call', name: 'apply_patch', input: 'patch content' }),
    item('custom_tool_call_output', { call_id: 'call', output: [{ type: 'input_text', text: 'success' }] }),
    message('assistant', long),
    '{"type":"response_item","payload":',
  )
  const session = await discover()
  const events = await read(session)
  const assistants = events.filter(entry => entry.type === 'assistant/message')
  const seq = assistants[0].seq
  expect(await adapter.readContent(session, { seq, maxChars: 21 })).toEqual({
    blocks: [{ kind: 'reasoning', text: 'Brief' }, { kind: 'tool-call', text: 'patch content' }], truncated: false,
  })
  expect(await adapter.readContent(session, { nodeId: `n${seq}`, maxChars: 5 })).toEqual({
    blocks: [{ kind: 'reasoning', text: 'Brief' }], truncated: true,
  })
  expect(await adapter.readContent(session, { seq, nodeId: String(seq), maxChars: 8 })).toEqual({
    blocks: [{ kind: 'reasoning', text: 'Brief' }, { kind: 'tool-call', text: 'pat' }], truncated: true,
  })
  expect(await adapter.readContent(session, { seq: assistants[1].seq, maxChars: long.length })).toEqual({
    blocks: [{ kind: 'text', text: long }], truncated: false,
  })
  expect(await adapter.readContent(session, { seq: eventOf(events, 'tool/call').seq, maxChars: 20 })).toEqual({
    blocks: [{ kind: 'tool-call', text: 'patch content' }], truncated: false,
  })
  expect(await adapter.readContent(session, { seq: eventOf(events, 'tool/result').seq, maxChars: 20 })).toEqual({
    blocks: [{ kind: 'text', text: 'success' }], truncated: false,
  })
  for (const query of [
    { maxChars: 20 }, { seq: 3.5, maxChars: 20 }, { seq: -1, maxChars: 20 }, { seq, maxChars: 0 }, { seq, maxChars: Infinity },
    { nodeId: 'invalid', maxChars: 20 }, { seq: seq + 1, nodeId: `n${seq}`, maxChars: 20 }, { seq: 1000, maxChars: 20 },
    { seq: eventOf(events, 'request/header').seq, maxChars: 20 },
  ]) expect(await adapter.readContent(session, query)).toBeNull()
})

test('supports parallel reads, aborted reads and revisions after append', async () => {
  const path = await write(ARCHIVE, meta())
  const session = await discover()
  const initial = await adapter.stat(session)
  expect(initial).not.toBeNull()
  const controller = new AbortController()
  controller.abort()
  expect(await adapter.readEvents(session, { signal: controller.signal })).toBeNull()
  await appendFile(path, '\n' + message('assistant', 'New answer'))
  const [left, right] = await Promise.all([
    adapter.readEvents(session), adapter.readEvents(session, { signal: new AbortController().signal }),
  ])
  expect(left).toEqual(right)
  expect(left?.revision).not.toBe(initial?.revision)
  expect(left?.revision).toBe((await adapter.stat(session))?.revision)
  expect(left?.events.at(-1)).toMatchObject({ type: 'assistant/message' })
})

test('drops oversized JSONL rows and resumes with the next UTF-8 record', async () => {
  const oversized = message('user', 'é'.repeat(8 * 1024 * 1024 + 128_000))
  const multiChunk = '🌳'.repeat(35_000) + ' End'
  const path = await write(ROLLOUT, oversized + '\r', meta() + '\r', message('user', multiChunk) + '\r')
  await appendFile(path, '\n' + oversized)
  const session = await discover()
  const log = await read(session)
  expect(log.map(entry => entry.type)).toEqual(['request/header', 'user/message'])
  expect(await adapter.readContent(session, { seq: 1, maxChars: multiChunk.length })).toEqual({
    blocks: [{ kind: 'text', text: multiChunk }], truncated: false,
  })
})

test('validates the opened handle before reading a rollout', async () => {
  const path = await write(ROLLOUT, meta())
  const session = await discover()
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  const readStream = vi.fn()
  vi.mocked(open).mockImplementationOnce(async (...args) => {
    const handle = await fs.open(...args)
    const stats = await handle.stat()
    vi.spyOn(stats, 'isFile').mockReturnValue(false)
    vi.spyOn(handle, 'stat').mockResolvedValueOnce(stats)
    vi.spyOn(handle, 'createReadStream').mockImplementation(readStream)
    return handle
  })
  expect(await adapter.readEvents(session)).toBeNull()
  vi.mocked(open).mockImplementationOnce(async (...args) => {
    const handle = await fs.open(...args)
    await link(path, path + '.backup')
    vi.spyOn(handle, 'createReadStream').mockImplementation(readStream)
    return handle
  })
  expect(await adapter.readEvents(session)).toBeNull()
  expect(readStream).not.toHaveBeenCalled()
})

test('rejects an inode swap or revision change during a read and releases an in-flight abort', async () => {
  const path = await write(ROLLOUT, meta(), message('assistant', 'Sample answer'))
  const session = await discover()
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(open).mockImplementationOnce(async (...args) => {
    await rename(path, path + '.original')
    await writeFile(path, meta())
    return await fs.open(...args)
  })
  expect(await adapter.readEvents(session)).toBeNull()
  await rename(path + '.original', path)
  vi.mocked(lstat).mockImplementationOnce(fs.lstat).mockImplementationOnce(async () => {
    await appendFile(path, '\n' + message('assistant', 'Appended during the read'))
    return await fs.lstat(path)
  })
  expect(await adapter.readEvents(session)).toBeNull()
  const controller = new AbortController()
  vi.mocked(open).mockImplementationOnce(async (...args) => {
    const handle = await fs.open(...args)
    const createReadStream = handle.createReadStream.bind(handle)
    vi.spyOn(handle, 'createReadStream').mockImplementationOnce(options => {
      const stream = createReadStream(options)
      stream.once('data', () => controller.abort())
      return stream
    })
    return handle
  })
  expect(await adapter.readEvents(session, { signal: controller.signal })).toBeNull()
  expect((await adapter.readEvents(session))?.events.at(-1)).toMatchObject({
    data: { message: { content: [{ text: 'Sample answer' }, { text: 'Appended during the read' }] } },
  })
})

test('handles malformed fields beside valid messages and tools', async () => {
  await write('archived_sessions', 'Not a directory')
  await write(ROLLOUT,
    JSON.stringify({ type: 'session_meta', payload: { id: NATIVE_ID } }),
    row('world_state', {}),
    event('item_completed'),
    item('message', { role: 'system', content: 'System prompt' }),
    item('message', { role: 'unsupported', content: null }),
    item('message', { role: 'user', content: [{ type: 'output_image' }, { type: 'unknown', text: 'Ignore' }] }),
    item('reasoning', { summary: [{ type: 'summary_text' }] }),
    item('additional_tools', { tools: null }),
    '{"type":"response_item","payload":{"type":"additional_tools","tools":[null,{"name":"sample","limit":1e900}]}}',
    row('turn_context', { model_provider: 'custom' }),
    row('turn_context', { turn_id: 'new' }),
    item('not_an_output', {}),
    row('response_item', {}),
    item('function_call', { name: 'bad', arguments: '{}' }),
    item('function_call', { call_id: '__proto__', name: 'bad', arguments: '{}' }),
    item('function_call', { call_id: 'unnamed', arguments: '{}' }),
    item('function_call', { call_id: 'bad', name: 'bad', arguments: null }),
    item('custom_tool_call_output', { output: 'No call' }),
    item('custom_tool_call_output', { call_id: '__proto__', output: 'Invalid call' }),
    item('function_call', { call_id: 'shell', name: 'shell_command', arguments: 'not JSON' }),
    item('function_call_output', { call_id: 'shell', output: 'Shell result', is_error: true }),
    durable('partial', { reasoning_output_tokens: 1 }),
    durable('implicit-reasoning', { output_tokens: 2 }),
    item('function_call_output', { call_id: 'orphaned', output: null }),
    item('function_call_output', { call_id: 'exit-zero', output: 'Chunk ID: 1\nProcess exited with code 0' }),
  )
  const session = await discover()
  const events = await read(session)
  expect(events[0]).toMatchObject({ type: 'request/header', timestamp: session.meta.createdAt })
  expect(eventOf(events, 'system/message').data).toMatchObject({ message: { content: [{ text: 'System prompt' }] } })
  const request = events.find(entry => entry.type === 'request/header' && JSON.stringify(entry.data).includes('"sample"'))
  expect(request?.data).toMatchObject({ header: { tools: [{ name: 'sample', limit: null }] } })
  expect(events.filter(entry => entry.type === 'tool/call')).toMatchObject([{ data: { name: 'bash', arguments: 'not JSON' } }])
  const image = eventOf(events, 'user/message')
  expect(image.data).toMatchObject({ content: [{ type: 'image' }] })
  expect(await adapter.readContent(session, { seq: image.seq, maxChars: 100 })).toBeNull()
  expect(eventOf(events, 'tool/result').data).toMatchObject({ message: { isError: true } })
})

test('catalogs direct codex exec and claude -p subagents invoked from Codex shell calls', async () => {
  const codexChild = '01a26bbb-065a-7231-a883-41d648fec76b'
  const claudeChild = '11111111-2222-3333-4444-555555555555'
  await write(ROLLOUT,
    meta({ id: NATIVE_ID }),
    item('function_call', { call_id: 'c1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'codex exec -o /tmp/worker.md "Run check"' }) }),
    item('function_call_output', { call_id: 'c1', output: `session id: ${codexChild}\nDone` }),
    item('message', { role: 'user', content: 'next' }),
    item('function_call', { call_id: 'c2', name: 'exec_command', arguments: JSON.stringify({ cmd: 'claude -p --output-format json "Summarize"' }) }),
    item('message', { role: 'user', content: 'flush assistant' }),
    item('function_call_output', { call_id: 'c2', output: [{ type: 'input_image' }, { type: 'input_text', text: JSON.stringify({ session_id: claudeChild, result: 'ok' }) }] }),
    item('function_call', { call_id: 'c3', name: 'exec_command', arguments: JSON.stringify({ cmd: `codex exec resume ${codexChild} "Follow up"` }) }),
    item('function_call_output', { call_id: 'c3', output: `session id: ${codexChild}\nDone` }),
  )
  const events = await read(await discover())
  expect(events.filter(entry => entry.type === 'subagent/catalog').map(entry => entry.data)).toMatchObject([
    { childId: `ext:codex:${codexChild}`, mode: 'external', label: 'worker', provider: 'codex' },
    { childId: `ext:claude:${claudeChild}`, mode: 'external', label: 'Summarize', provider: 'claude' },
  ])
})

test('infers provider from model family when session_meta omits model_provider while keeping explicit providers', async () => {
  await write(ROLLOUT,
    meta({ id: NATIVE_ID }),
    row('turn_context', { turn_id: 't1', model: 'gemini-4-neon-high' }),
    row('turn_context', { turn_id: 't2', model: 'custom-local' }),
    row('turn_context', { turn_id: 't3', model: 'claude-opus-5-5', model_provider: 'custom-gw' }),
    row('turn_context', { turn_id: 't4', model: 'gemini-4-argon' }),
  )
  const events = await read(await discover())
  const configs = events.filter(entry => entry.type === 'request/header').map(entry => (entry.data as { header: { config: unknown } }).header.config)
  expect(configs).toEqual([
    { provider: 'openai' },
    { provider: 'google', model: 'gemini-4-neon-high' },
    { provider: 'openai', model: 'custom-local' },
    { provider: 'custom-gw', model: 'claude-opus-5-5' },
    { provider: 'custom-gw', model: 'gemini-4-argon' },
  ])
})
