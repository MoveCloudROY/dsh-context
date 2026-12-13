import assert from 'node:assert/strict'
import { constants } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createContextActivityDefinition } from '../../src/host/activity'
import { createClaudeAdapter } from '../../src/host/external/claude'
import { ExternalRegistry } from '../../src/host/external/registry'
import type { CanonicalEvent } from '../../src/host/external/types'
import { createContextHeadersDefinition } from '../../src/host/headers'
import { estimateSystemContent } from '../../src/shared/estimate'
import { formatExternalSessionId } from '../../src/shared/external'
import { assertPlainJson, driveTimeline } from './helpers/projection'

vi.mock('node:fs', async (load) => {
  const fs = await load<typeof import('node:fs')>()
  return { ...fs, constants: { ...fs.constants } }
})
vi.mock('node:fs/promises', { spy: true })
vi.mock('node:os', { spy: true })

const PARENT = '00000000-0000-4000-8000-000000000001'
const OTHER = '00000000-0000-4000-8000-000000000002'
const PARENT_ID = formatExternalSessionId('claude', PARENT)
const CHILD_ID = formatExternalSessionId('claude', 'agent-a123456')
const START = Date.parse('2026-05-14T10:00:00.000Z')
const adapter = createClaudeAdapter()

let temp: string
let root: string
let project: string
let parent: string

function lineOf(row: unknown): string {
  return JSON.stringify(row) + '\n'
}

async function transcript(path: string, rows: unknown[], tail = ''): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true })
  await fs.writeFile(path, rows.map(lineOf).join('') + tail)
}

async function session(id = PARENT_ID) {
  const found = (await adapter.discover({ root })).find(value => value.meta.id === id)
  assert.ok(found)
  return found
}

function message(type: 'user' | 'assistant', ms: number, uuid: string, content: unknown, details = {}, extra = {}) {
  return { type, uuid, timestamp: new Date(START + ms).toISOString(), message: { role: type, content, ...details }, ...extra }
}

function textBlock(text: unknown) {
  return { type: 'text', text }
}

function promptSnapshot(systemPrompt: unknown, uuid?: string) {
  return { type: 'attachment', uuid, attachment: { type: 'prompt_snapshot', systemPrompt } }
}

function use(id: unknown, name: unknown, input?: unknown) {
  return { type: 'tool_use', id, name, input }
}

function result(id: unknown, content?: unknown, isError?: boolean) {
  return { type: 'tool_result', tool_use_id: id, content, is_error: isError }
}

beforeEach(async () => {
  const tempBase = resolve('.tmp')
  await fs.mkdir(tempBase, { recursive: true })
  temp = await fs.mkdtemp(join(tempBase, 'external-claude-'))
  root = join(temp, 'projects')
  project = join(root, '-work-example')
  parent = join(project, PARENT + '.jsonl')
  vi.clearAllMocks()
})

afterEach(async () => {
  vi.restoreAllMocks()
  await fs.rm(temp, { recursive: true, force: true })
})

describe('Claude Code adapter', () => {
  test('discovers UUID transcripts and subagents using the configured or default root', async () => {
    const childDir = join(project, PARENT, 'subagents')
    const child = join(childDir, 'agent-a123456.jsonl')
    const credential = join(temp, '.credentials.json')
    await fs.writeFile(credential, 'credential')
    await transcript(parent, [
      message('user', 1, 'old-cwd', 'Begin', {}, { cwd: '/old' }),
      { type: 'custom-title', customTitle: 'Earlier' },
      message('user', 20, 'new-cwd', 'Continue', {}, { cwd: '/work/example' }),
      { type: 'custom-title', customTitle: 'Custom' },
      { type: 'custom-title', customTitle: '' },
      { type: 'summary', summary: 'Later generated title' },
    ])
    await transcript(child, [{ type: 'summary', summary: 'Delegate', timestamp: new Date(START + 5).toISOString() }])
    await transcript(join(childDir, 'agent-a123456.meta.json'), [])
    await transcript(join(childDir, 'agent-.jsonl'), [])
    await transcript(join(childDir, OTHER + '.jsonl'), [])
    await transcript(join(childDir, 'auth.jsonl'), [])
    await transcript(join(project, 'auth.jsonl'), [])
    await transcript(join(project, 'unrelated'), [])
    await transcript(join(project, PARENT, 'another', OTHER + '.jsonl'), [])
    await fs.mkdir(join(project, OTHER), { recursive: true })
    await fs.link(credential, join(project, OTHER + '.jsonl'))
    if (process.platform !== 'win32') {
      await fs.symlink(credential, join(childDir, 'agent-linked.jsonl'))
      await fs.symlink(childDir, join(project, OTHER, 'subagents'))
      await fs.symlink(project, join(root, '-linked-project'))
    }

    const sessions = await adapter.discover({ root })
    expect(adapter).toMatchObject({ harness: 'claude', version: 3 })
    expect(sessions).toHaveLength(2)
    expect(sessions).toEqual(expect.arrayContaining([
      {
        ref: child,
        meta: {
          id: CHILD_ID, parentSession: PARENT_ID, origin: 'subagent', title: 'Delegate',
          createdAt: START + 5, updatedAt: START + 5, fidelity: 'full', cotFidelity: 'plaintext',
        },
      },
      {
        ref: parent,
        meta: {
          id: PARENT_ID, title: 'Custom', cwd: '/work/example',
          createdAt: START + 1, updatedAt: START + 20, fidelity: 'full', cotFidelity: 'plaintext',
        },
      },
    ]))
    expect(fs.open).toHaveBeenCalledTimes(2)
    expect(vi.mocked(fs.open).mock.calls.map(([file]) => file)).toEqual(expect.arrayContaining([parent, child]))
    expect(await adapter.readEvents(sessions.find(s => s.meta.id === CHILD_ID)!)).toMatchObject({
      events: [{ seq: 0, type: 'session/title', data: { title: 'Delegate' } }],
    })

    vi.mocked(os.homedir).mockReturnValue(temp)
    expect(await adapter.discover({ root: '' })).toEqual([])
    await transcript(join(temp, '.claude', 'projects', '-other', OTHER + '.jsonl'), [])
    await fs.mkdir(join(temp, '.claude', 'projects', '-other', OTHER))
    const defaults = await adapter.discover({ root: '' })
    expect(defaults.map(value => value.meta.id)).toEqual([formatExternalSessionId('claude', OTHER)])
    expect(await adapter.discover({ root: credential })).toEqual([])
  })

  test('uses one identity across copied project directories and falls back to file times', async () => {
    await transcript(parent, [])
    const old = join(root, '-a', PARENT + '.jsonl')
    const latest = join(root, '-z', PARENT + '.jsonl')
    const newest = join(root, '-zz', PARENT + '.jsonl')
    for (const path of [old, latest, newest]) await transcript(path, [])
    for (const [path, offset] of [[old, 10], [parent, 10], [latest, 20], [newest, 10]] as const) {
      await fs.utimes(path, new Date(START + offset), new Date(START + offset))
    }
    const { birthtimeMs, mtimeMs, size, ino } = await fs.stat(latest)
    const found = await session()
    expect(found).toEqual({
      ref: latest,
      meta: {
        id: PARENT_ID,
        createdAt: Math.trunc(birthtimeMs > 0 ? birthtimeMs : mtimeMs),
        updatedAt: Math.trunc(mtimeMs),
        fidelity: 'full',
        cotFidelity: 'plaintext',
      },
    })
    expect(await adapter.stat(found)).toEqual({ revision: `${size}:${mtimeMs}:${ino}` })
    expect(await adapter.readEvents(found)).toEqual({ revision: `${size}:${mtimeMs}:${ino}`, events: [] })
    await fs.unlink(latest)
    expect(await adapter.stat(found)).toBeNull()
    expect(await adapter.readEvents(found)).toBeNull()
    expect(await adapter.readContent(found, { seq: 0, maxChars: 10 })).toBeNull()
    expect((await session()).ref).toBe(old)
  })

  test('samples a bounded prefix and tail for discovery and reads the full log on demand', async () => {
    const filler = { type: 'irrelevant', text: 'x'.repeat(400 * 1024) }
    const latest = message('assistant', 100, 'latest', 'End')
    await transcript(parent, [
      message('user', 0, 'first', 'Begin', {}, { cwd: '/workspace' }),
      { type: 'summary', summary: 'Prefix title' },
      filler,
      message('user', -50, 'middle', 'Middle', {}, { cwd: '/unseen' }),
      { type: 'custom-title', customTitle: 'Middle title' },
      filler,
      latest,
    ], JSON.stringify({ type: 'custom-title', customTitle: 'Tail title' }))
    const handle = await fs.open(parent, 'r')
    const read = vi.spyOn(handle, 'read')
    vi.mocked(fs.open).mockResolvedValueOnce(handle)
    const found = await session()
    const bytesRequested = read.mock.calls.reduce((sum, args) => sum + Number(Array.from(args)[2]), 0)
    expect(bytesRequested).toBe(320 * 1024 + 1)
    expect(found.meta).toMatchObject({ createdAt: START, updatedAt: START + 100, cwd: '/workspace', title: 'Tail title' })
    expect((await adapter.readEvents(found))?.events.map(event => event.type)).toEqual([
      'user/message', 'session/title', 'user/message', 'session/title', 'assistant/message', 'session/title',
    ])
    await fs.appendFile(parent, '\n' + lineOf(filler))
    const { mtimeMs } = await fs.stat(parent)
    expect((await session()).meta).toMatchObject({ createdAt: START, updatedAt: Math.trunc(mtimeMs), title: 'Prefix title' })
  })

  test.each([
    { birthtimeMs: START + 10.4, createdAt: START + 10 },
    { birthtimeMs: 0, createdAt: START + 45 },
])('uses integer filesystem timestamps and opens with available flags', async ({ birthtimeMs, createdAt }) => {
    await transcript(parent, [])
    const handle = await fs.open(parent, 'r')
    const stat = Object.assign(await handle.stat(), { birthtimeMs, mtimeMs: START + 45.9 })
    vi.spyOn(handle, 'stat').mockResolvedValue(stat)
    vi.mocked(fs.open).mockResolvedValueOnce(handle)
    const native = { O_NOFOLLOW: constants.O_NOFOLLOW, O_NONBLOCK: constants.O_NONBLOCK }
    try {
      Object.assign(constants, { O_NOFOLLOW: undefined, O_NONBLOCK: undefined })
      const found = await session()
      expect(found.meta).toMatchObject({ createdAt, updatedAt: START + 45 })
      expect(fs.open).toHaveBeenLastCalledWith(parent, constants.O_RDONLY)
    } finally {
      Object.assign(constants, native)
    }
  })

  test('folds streamed assistant fragments once and preserves request, command, file and context data', async () => {
    const usage = { input_tokens: 7, cache_read_input_tokens: 11, cache_creation_input_tokens: 13, output_tokens: 5 }
    const claude = { model: 'claude-sonnet-4-6', id: 'msg-a', usage }
    await transcript(parent, [
      message('user', 0, 'human-a', 'Inspect the project'),
      { type: 'summary', summary: 'Generated' },
      { type: 'custom-title', customTitle: 'User title' },
      { type: 'summary', summary: 'Ignored generated title' },
      message('assistant', 10, 'thinking-a', [{ type: 'thinking', thinking: 'Check the tree', signature: 'hidden' }], claude, { apiBlockIndex: 0 }),
      message('assistant', 12, 'text-a', [textBlock('I will inspect it')], claude, { apiBlockIndex: 1 }),
      message('assistant', 13, 'call-a', [use('bash-call', 'Bash', { command: 'pwd' })], claude, { apiBlockIndex: 2 }),
      message('user', 40, 'result-shell', [result('bash-call', '/workspace')]),
      message('assistant', 45, 'call-b', [use('edit-call', 'Edit', { file_path: '/workspace/file', old_string: 'a', new_string: 'b\nc' })],
        { ...claude, usage: { output_tokens: 9 } }, { apiBlockIndex: 3 }),
      message('assistant', 46, 'duplicate-b', [use('edit-call', 'Edit', {})], claude, { apiBlockIndex: 3 }),
      message('user', 50, 'result-edit', [result('edit-call', [textBlock('Saved')], true)]),
      message('assistant', 52, 'a-reply', 'Done',
        { model: claude.model, id: 'msg-b', usage: { input_tokens: 1, output_tokens: 2 } }),
      { type: 'system', subtype: 'compact_boundary', compactMetadata: { preTokens: 40 }, uuid: 'compact' },
      message('user', 60, 'summary', 'Earlier messages summarized', {}, { isCompactSummary: true }),
      message('user', 61, 'injection', [textBlock('Session metadata')], {}, { isMeta: true }),
      message('user', 62, 'human-b', 'Continue'),
      message('assistant', 75, 'last', [textBlock('Finished')], { model: 'some-proxy-model', id: 'msg-c' }),
    ])

    const registry = new ExternalRegistry({ externalClaudeDir: root })
    registry.register(adapter)
    try {
      const observed = await registry.observe(PARENT_ID)
      assert.ok(observed)
      assertPlainJson(observed.events)
      expect(observed.events.map(event => event.seq)).toEqual(observed.events.map((_, i) => i))
      expect(observed.events.filter(event => event.type === 'session/title').map(event => event.data)).toEqual([
        { title: 'Generated', source: { kind: 'fallback' }, messageSeqs: [] },
        { title: 'User title', source: { kind: 'user' }, messageSeqs: [] },
      ])
      const assistants = observed.events.filter(event => event.type === 'assistant/message')
      expect(assistants).toHaveLength(3)
      expect(assistants[0]).toMatchObject({
        time: START + 10,
        surfaceOp: 'append',
        data: {
          turn: 1, step: 0, usage: { inputTokens: 7, cacheReadTokens: 11, cacheWriteTokens: 13, outputTokens: 5 },
          message: { id: 'msg-a', content: [
            { type: 'reasoning', text: 'Check the tree' },
            textBlock('I will inspect it'),
            { type: 'tool-call', id: 'bash-call', name: 'bash', arguments: '{"command":"pwd"}' },
            { type: 'tool-call', id: 'edit-call', name: 'edit', arguments: '{"file_path":"/workspace/file","old_string":"a","new_string":"b\\nc"}' },
          ] },
        },
      })
      const content = await registry.readContent(PARENT_ID, { nodeId: 'msg-a', maxChars: 23 })
      expect(content).toEqual({
        blocks: [{ kind: 'reasoning', text: 'Check the tree' }, { kind: 'text', text: 'I will in' }],
        truncated: true,
      })
      expect(await registry.readContent(PARENT_ID, { seq: assistants[0].seq, nodeId: 'thinking-a', maxChars: 14 })).toEqual({
        blocks: [{ kind: 'reasoning', text: 'Check the tree' }],
        truncated: true,
      })
      const edit = observed.events.find(event => event.type === 'tool/call' && (event.data as { callId?: string }).callId === 'edit-call')
      expect(await registry.readContent(PARENT_ID, { seq: edit!.seq })).toEqual({
        blocks: [{ kind: 'tool-call', text: '{"file_path":"/workspace/file","old_string":"a","new_string":"b\\nc"}' }],
        truncated: false,
      })
      expect(await registry.readContent(PARENT_ID, { nodeId: 'result-shell' })).toEqual({
        blocks: [{ kind: 'text', text: '/workspace' }], truncated: false,
      })

      const activity = createContextActivityDefinition()
      const days = observed.events.reduce((state, event) => activity.apply(state, event as never), activity.init()).days
      expect(Object.values(days)).toEqual([expect.objectContaining({
        requests: 3, tokens: 39, turns: 2, toolCalls: 2, toolsMs: 32,
        cmds: { pwd: { n: 1, last: START + 13 } },
        tools: { bash: { n: 1, last: START + 40 }, edit: { n: 1, last: START + 50 } },
      })])

      const { state, view } = driveTimeline(observed.events as never)
      expect(state.humanInputs).toBe(2)
      expect(state.cost).toEqual(assertPlainJson(Object.values(days)[0].cost))
      expect(state.requests.map(r => r.prompt)).toEqual([31, 1, undefined])
      expect(view.commands).toMatchObject([{ tool: 'bash', cmd: 'pwd', status: 'completed' }])
      expect(view.fileOps).toMatchObject([{ kind: 'write', path: '/workspace/file', added: 2, removed: 1, err: true }])
      expect(view.events.filter(event => event.kind === 'compaction')).toHaveLength(1)
      expect(await registry.readContent(PARENT_ID, { nodeId: 'summary' })).toMatchObject({
        blocks: [{ kind: 'text', text: 'Earlier messages summarized' }],
      })
      const headers = createContextHeadersDefinition()
      const headerState = observed.events.reduce((state, event) => headers.apply(state, event as never), headers.init())
      expect(headers.wire.view(headerState)).toEqual({
        headers: observed.events.filter(event => event.type === 'request/header').map(event => ({ seq: event.seq, time: event.time, tools: [] })),
      })
    } finally {
      registry.dispose()
    }
  })

  test.each([
    { form: 'string', systemPrompt: 'Follow the user instructions.', texts: ['Follow the user instructions.'] },
    {
      form: 'array',
      systemPrompt: ['Follow the user instructions.', '', 42, null, 'Preserve formatting.\n'],
      texts: ['Follow the user instructions.', 'Preserve formatting.\n'],
    },
  ])('folds and serves a Claude prompt snapshot as a $form', async ({ systemPrompt, texts }) => {
    await transcript(parent, [promptSnapshot(systemPrompt, 'snapshot')])
    const found = await session()
    const log = await adapter.readEvents(found)
    assert.ok(log)
    const content = texts.map(textBlock)
    expect(log.events).toEqual([{
      seq: 0,
      timestamp: found.meta.createdAt,
      type: 'system/message',
      surfaceOp: 'append',
      data: { message: { id: 'snapshot', role: 'system', source: { kind: 'claude' }, content } },
    }])
    const { view } = driveTimeline(log.events.map(({ timestamp, ...event }) => ({ ...event, time: timestamp })) as never)
    expect(view.current.system).toBeGreaterThan(0)
    expect(view.current.system).toBe(estimateSystemContent(content))
    const expected = { blocks: texts.map(text => ({ kind: 'text', text })), truncated: false }
    expect(await adapter.readContent(found, { seq: 0, maxChars: 100 })).toEqual(expected)
    expect(await adapter.readContent(found, { nodeId: 'snapshot', maxChars: 100 })).toEqual(expected)
  })

  test('keeps the system prompt through compaction and replaces it with each new snapshot', async () => {
    const first = 'Original system instructions.'
    const latest = 'The final snapshot changes the system instructions for subsequent requests.'
    await transcript(parent, [
      message('user', 0, 'old', 'Previous request'),
      promptSnapshot(first, 'first-snapshot'),
      message('assistant', 2, 'old-answer', 'Previous answer'),
      { type: 'system', subtype: 'compact_boundary', parentUuid: null, logicalParentUuid: 'old-answer' },
      message('user', 4, 'summary', 'Conversation summary', {}, { isCompactSummary: true }),
      promptSnapshot('Intermediate instructions.', 'second-snapshot'),
      promptSnapshot(latest),
    ])
    const found = await session()
    const log = await adapter.readEvents(found)
    assert.ok(log)
    expect(log.events[3].data).toMatchObject({ shadowedSeqs: [0, 2], shadowedRange: { start: 0, end: 2 } })
    expect(log.events[4].sourceEventSeqs).toEqual([0, 2])
    expect(log.events[5].surfaceOp).toEqual({ op: 'replace', startSeq: 1, endSeq: 1 })
    expect(log.events[6]).toMatchObject({
      surfaceOp: { op: 'replace', startSeq: 5, endSeq: 5 },
      data: { message: { id: 'claude-6', content: [textBlock(latest)] } },
    })
    const { state, states, view } = driveTimeline(log.events.map(({ timestamp, ...event }) => ({ ...event, time: timestamp })) as never)
    expect(states[5].systemTokens).toBe(estimateSystemContent([textBlock(first)]))
    expect(state.surface.map(node => node.seq)).toEqual([4])
    expect(state.systems?.map(node => node.seq)).toEqual([6])
    expect(view.current.system).toBe(estimateSystemContent([textBlock(latest)]))
    expect(await adapter.readContent(found, { nodeId: 'claude-6', maxChars: 100 })).toEqual({
      blocks: [{ kind: 'text', text: latest }], truncated: false,
    })
  })

  test('replaces only the surface prefix identified by a compact boundary', async () => {
    await transcript(parent, [
      message('user', 1, 'old', 'Old prompt'),
      message('assistant', 2, 'retained', [textBlock('Keep this answer')], { id: 'retained-response' }),
      { type: 'system', subtype: 'compact_boundary', uuid: 'partial', compactMetadata: { preservedSegment: { headUuid: 'retained' } } },
      message('user', 3, 'partial-summary', 'Summary of the old prompt', {}, { isCompactSummary: true }),
      { type: 'system', subtype: 'compact_boundary', uuid: 'full', parentUuid: null, logicalParentUuid: 'retained' },
      message('user', 4, 'full-summary', 'Summary of the prior context', {}, { isCompactSummary: true }),
      { type: 'system', subtype: 'compact_boundary', compactMetadata: { preservedSegment: { headUuid: 'missing' } } },
      message('user', 5, 'unknown-summary', 'Additional summary', {}, { isCompactSummary: true }),
      { type: 'system', subtype: 'compact_boundary', parentUuid: null, logicalParentUuid: 'missing' },
      message('user', 6, 'unknown-full-summary', 'Summary with no known parent', {}, { isCompactSummary: true }),
      message('user', 7, 'standalone-summary', 'Standalone summary', {}, { isCompactSummary: true }),
    ])
    const found = await session()
    const log = await adapter.readEvents(found)
    assert.ok(log)
    assertPlainJson(log)
    const [partial, partialSummary, full, fullSummary, , unknownSummary, , unknownFullSummary, standaloneSummary] = log.events.slice(2)
    expect(partial.data).toMatchObject({ summary: [textBlock('Summary of the old prompt')], shadowedSeqs: [0] })
    expect(partialSummary).toMatchObject({
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 }, sourceEventSeqs: [0],
    })
    expect(full.data).toMatchObject({ shadowedSeqs: [partialSummary.seq, 1] })
    expect(fullSummary).toMatchObject({
      surfaceOp: { op: 'replace', startSeq: partialSummary.seq, endSeq: 1 }, sourceEventSeqs: [partialSummary.seq, 1],
    })
    expect(unknownSummary.surfaceOp).toBe('append')
    expect(unknownFullSummary.surfaceOp).toBe('append')
    expect(standaloneSummary.surfaceOp).toBe('append')
    const events = log.events.map(({ timestamp, ...event }) => ({ ...event, time: timestamp }))
    const { state } = driveTimeline(events as never)
    expect(state.surface.map(node => node.seq)).toEqual([fullSummary.seq, unknownSummary.seq, unknownFullSummary.seq, standaloneSummary.seq])
    expect(state.humanInputs).toBe(1)
    expect(await adapter.readContent(found, { seq: partialSummary.seq, maxChars: 7 })).toEqual({
      blocks: [{ kind: 'text', text: 'Summary' }], truncated: true,
    })
  })

  test('preserves every surface event emitted for the first row of a retained segment', async () => {
    await transcript(parent, [
      message('user', 0, 'old', 'Old prompt'),
      message('user', 1, 'retained', [textBlock('Keep the prompt'), result('one', 'First output'), result('two', 'Second output')]),
      message('assistant', 2, 'response', 'Beginning of response', { id: 'response' }),
      message('assistant', 3, 'retained', 'End of response', { id: 'response' }),
      { type: 'system', subtype: 'compact_boundary', compactMetadata: { preservedSegment: { headUuid: 'retained' } } },
      message('user', 4, 'summary', 'Summary', {}, { isCompactSummary: true }),
    ])
    const log = await adapter.readEvents(await session())
    assert.ok(log)
    const { state } = driveTimeline(log.events.map(({ timestamp, ...event }) => ({ ...event, time: timestamp })) as never)
    expect(state.surface.map(node => [node.seq, node.cat])).toEqual([
      [6, 'inject'], [1, 'user'], [2, 'tool'], [3, 'tool'], [4, 'assistant'],
    ])
    expect(log.events[6]).toMatchObject({ sourceEventSeqs: [0], surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 } })
  })

  test('streams multichunk UTF-8 and skips malformed rows while keeping a complete final row without a newline', async () => {
    const sample = 'x'.repeat(200_000) + '🙂'.repeat(40_000)
    await fs.mkdir(project, { recursive: true })
    await fs.writeFile(parent, [
      '',
      'null',
      '[]',
      '{"broken":',
      JSON.stringify(message('user', 0, 'large', sample)),
      JSON.stringify(message('user', 1, 'tail', 'Final text')),
    ].join('\r\n'))
    const found = await session()
    const long = await adapter.readContent(found, { nodeId: 'large', maxChars: sample.length })
    expect(long).toEqual({ blocks: [{ kind: 'text', text: sample }], truncated: false })
    expect(await adapter.readContent(found, { seq: 0, maxChars: 11 })).toEqual({
      blocks: [{ kind: 'text', text: 'x'.repeat(11) }], truncated: true,
    })
    expect(await adapter.readContent(found, { seq: 1, nodeId: 'large', maxChars: 11 })).toBeNull()
    expect(await adapter.readContent(found, { seq: 1, maxChars: 12 })).toEqual({
      blocks: [{ kind: 'text', text: 'Final text' }], truncated: false,
    })
    const before = await adapter.stat(found)
    await fs.appendFile(parent, '\r\n{"type":')
    const log = await adapter.readEvents(found)
    expect(log?.revision).not.toBe(before?.revision)
    expect(log?.revision).toBe((await adapter.stat(found))?.revision)
    expect(log?.events).toHaveLength(2)
  })

  test('skips an oversized UTF-8 row and keeps decoding subsequent rows', async () => {
    const oversized = '🙂'.repeat(4 * 1024 * 1024 + 64 * 1024)
    await transcript(parent, [
      message('user', 0, 'first', 'Before'),
      message('user', 1, 'oversized', oversized),
      message('user', 2, 'last', 'After 🙂'),
    ])
    const found = await session()
    const log = await adapter.readEvents(found)
    expect(log?.events.map(event => event.seq)).toEqual([0, 1])
    expect(await adapter.readContent(found, { nodeId: 'oversized', maxChars: 30 })).toBeNull()
    expect(await adapter.readContent(found, { seq: 1, maxChars: 30 })).toEqual({
      blocks: [{ kind: 'text', text: 'After 🙂' }], truncated: false,
    })
  })

  test('handles malformed variants, missing fields, sparse usage and tool result rows', async () => {
    await transcript(parent, [
      { type: 'attachment' },
      { type: 'attachment', attachment: [] },
      { type: 'attachment', attachment: { type: 'other', systemPrompt: 'Unrelated text' } },
      promptSnapshot(undefined),
      promptSnapshot({ text: 'Malformed prompt' }),
      promptSnapshot(''),
      promptSnapshot([]),
      promptSnapshot(['', 123, null]),
      { type: 'assistant', timestamp: -1, message: null },
      { type: 'assistant', message: { model: '<synthetic>' } },
      { type: 'assistant', isApiErrorMessage: true, message: {} },
      { type: 'user', message: {} },
      { type: 'user', uuid: 'plain', timestamp: 'bad', message: { content: [null, textBlock(2), { type: 'image' }, result(null), textBlock('')] } },
      { type: 'assistant', uuid: 'no-native-id', message: { usage: [], content: [null, use(null, 'Bash'), use('missing-name', null)] } },
      { type: 'assistant', message: { usage: { output_tokens: '5', input_tokens: -1, cache_read_input_tokens: 3.1 } } },
      { type: 'assistant', message: { id: 'unindexed', content: [use('job', 'CustomTool')], usage: { input_tokens: 0 } } },
      { type: 'assistant', message: { id: 'unindexed', content: [use('job', 'CustomTool', { ignored: true }), textBlock('Then')] } },
      { type: 'assistant', message: { id: 'unindexed', content: [{ type: 'redacted_thinking', data: 'opaque' }] } },
      { type: 'tool_result', tool_use_id: 'job' },
      { type: 'system', subtype: 'compact_boundary', compactMetadata: { preTokens: -1 } },
      { type: 'assistant', message: { id: 'other', usage: { output_tokens: 2 } } },
    ])
    const found = await session()
    const log = await adapter.readEvents(found, {})
    assert.ok(log)
    assertPlainJson(log)
    expect(log.events.map(({ seq, type }) => [seq, type])).toEqual([
      [0, 'user/message'], [1, 'assistant/message'], [2, 'assistant/message'], [3, 'assistant/message'], [4, 'tool/call'],
      [5, 'tool/result'], [6, 'compaction/summary'], [7, 'assistant/message'],
    ])
    const get = (event: CanonicalEvent) => event.data
    expect(log.events.slice(3, 7).map(get)).toMatchObject([
      { message: { id: 'unindexed', content: [{ type: 'tool-call', id: 'job', name: 'CustomTool', arguments: '{}' }, textBlock('Then')] }, usage: { inputTokens: 0 } },
      { callId: 'job', arguments: '{}' },
      { message: { toolCallId: 'job', content: [] } },
      { compactionId: 'claude-6' },
    ])
    expect(await adapter.readContent(found, { nodeId: 'unindexed', maxChars: 3 })).toEqual({
      blocks: [{ kind: 'tool-call', text: '{}' }, { kind: 'text', text: 'T' }], truncated: true,
    })
    expect(await adapter.readContent(found, { nodeId: 'unindexed', maxChars: 10 })).toMatchObject({ truncated: false })
    expect(await adapter.readContent(found, { seq: 1, maxChars: 12 })).toBeNull()
    expect(await adapter.readContent(found, { seq: 6, maxChars: 12 })).toBeNull()
    expect(await adapter.readContent(found, { maxChars: 12 })).toBeNull()
    expect(await adapter.readContent(found, { seq: 0, maxChars: 0 })).toBeNull()
    expect(await adapter.readContent(found, { seq: 0, maxChars: 1.5 })).toBeNull()
    expect(await adapter.readContent(found, { seq: 0, maxChars: 12 })).toEqual({
      blocks: [{ kind: 'text', text: '' }], truncated: false,
    })
  })

  test('isolates permission failures, changed files and invalid references', async () => {
    await transcript(parent, [message('user', 0, 'prompt', 'First')])
    const found = await session()
    const unprivileged = vi.spyOn(fs, 'open').mockRejectedValueOnce(Object.assign(new Error('Denied'), { code: 'EACCES' }))
    expect(await adapter.discover({ root })).toEqual([])
    unprivileged.mockRestore()
    const wrongId = { ...found, meta: { ...found.meta, id: CHILD_ID } }
    expect(await adapter.stat(wrongId)).toBeNull()
    expect(await adapter.readEvents(wrongId)).toBeNull()
    expect(await adapter.readContent(wrongId, { seq: 0, maxChars: 50 })).toBeNull()
    expect(await adapter.stat({ ...found, ref: join(project, 'auth.jsonl') })).toBeNull()
    const wrongParent = { ref: join(project, 'not-a-session', 'subagents', 'agent-a123456.jsonl'), meta: wrongId.meta }
    expect(await adapter.stat(wrongParent)).toBeNull()
    if (process.platform !== 'win32') {
      const moved = parent + '.old'
      await fs.rename(parent, moved)
      await fs.symlink(moved, parent)
      expect(await adapter.stat(found)).toBeNull()
      expect(await adapter.readEvents(found)).toBeNull()
      await fs.unlink(parent)
      await fs.rename(moved, parent)
    }
    const [a, b] = await Promise.all([adapter.readEvents(found), adapter.readEvents(found)])
    expect(a).toEqual(b)
    const controller = new AbortController()
    controller.abort()
    expect(await adapter.readEvents(found, { signal: controller.signal })).toBeNull()
  })

  test('drops inconsistent snapshots and closes descriptors on short reads, aborts and inode swaps', async () => {
    await transcript(parent, [message('user', 0, 'prompt', 'First')])
    const found = await session()
    const before = await adapter.stat(found)
    const changing = await fs.open(parent, 'r')
    const original = await changing.stat()
    const append = lineOf(message('user', 1, 'later', 'Appended'))
    vi.spyOn(changing, 'stat').mockImplementationOnce(async () => {
      await fs.appendFile(parent, append)
      return original
    })
    vi.mocked(fs.open).mockResolvedValueOnce(changing)
    expect(await adapter.readEvents(found)).toBeNull()
    expect(changing.fd).toBe(-1)
    const after = await adapter.readEvents(found)
    expect(after?.events).toHaveLength(2)
    expect(after?.revision).not.toBe(before?.revision)

    const short = await fs.open(parent, 'r')
    const longer = await short.stat()
    vi.spyOn(short, 'stat').mockImplementationOnce(async () => {
      await fs.truncate(parent, 0)
      return longer
    })
    vi.mocked(fs.open).mockResolvedValueOnce(short)
    expect(await adapter.readEvents(found)).toBeNull()
    expect(short.fd).toBe(-1)

    await fs.writeFile(parent, append)
    const controller = new AbortController()
    const aborted = await fs.open(parent, 'r')
    const abortStat = await aborted.stat()
    vi.spyOn(aborted, 'stat').mockImplementationOnce(async () => {
      controller.abort()
      return abortStat
    })
    vi.mocked(fs.open).mockResolvedValueOnce(aborted)
    expect(await adapter.readEvents(found, { signal: controller.signal })).toBeNull()
    expect(aborted.fd).toBe(-1)

    const different = join(project, OTHER + '.jsonl')
    await fs.writeFile(different, append)
    const exchanged = await fs.open(different, 'r')
    vi.mocked(fs.open).mockResolvedValueOnce(exchanged)
    expect(await adapter.readEvents(found)).toBeNull()
    expect(exchanged.fd).toBe(-1)
  })

  test('catalogs direct codex exec subagents invoked through Bash without duplicating resumes', async () => {
    const childUuid = '01a26bda-c3ae-7241-b550-98af7ca2b876'
    await transcript(parent, [
      message('assistant', 1, 'a-1', [
        { type: 'tool_use', id: 'c-1', name: 'Bash', input: { command: 'codex exec -m gpt-6.2-sol "Audit module"', description: 'Audit via Codex' } },
      ], { id: 'msg-1', model: 'claude-sonnet-4-6' }),
      message('user', 2, 'u-1', [
        { type: 'tool_result', tool_use_id: 'c-1', content: `model: gpt-6.2-sol\nsession id: ${childUuid}\nDone` },
      ]),
      message('assistant', 3, 'a-2', [
        { type: 'tool_use', id: 'c-2', name: 'Bash', input: { command: `codex exec resume ${childUuid} "Fix warning"` } },
      ], { id: 'msg-2', model: 'claude-sonnet-4-6' }),
      message('user', 4, 'u-2', [
        { type: 'tool_result', tool_use_id: 'c-2', content: `session id: ${childUuid}\nFixed` },
      ]),
    ])
    const log = await adapter.readEvents(await session())
    expect(log?.events.filter(event => event.type === 'subagent/catalog')).toMatchObject([{
      data: {
        childId: `ext:codex:${childUuid}`,
        mode: 'external',
        label: 'Audit via Codex',
        provider: 'codex',
        model: 'gpt-6.2-sol',
      },
    }])
  })
})
