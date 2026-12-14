import { execFileSync } from 'node:child_process'
import { constants } from 'node:fs'
import { appendFile, link, lstat, mkdir, mkdtemp, open, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { foldSurface, type SessionEvent } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createContextActivityDefinition } from '../../src/host/activity'
import { createAntigravityAdapter } from '../../src/host/external/antigravity'
import type { CanonicalEvent, DiscoveredExternalSession } from '../../src/host/external/types'
import type { TimelineEvent } from '../../src/host/fold'
import { createContextHeadersDefinition } from '../../src/host/headers'
import { assertPlainJson, driveTimeline } from './helpers/projection'

vi.mock('node:fs', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs')>()
  return { ...original, constants: { ...original.constants } }
})
vi.mock('node:fs/promises', { spy: true })
vi.mock('node:os', { spy: true })

const adapter = createAntigravityAdapter()
const start = '2026-11-24T19:44:47Z'
const plannerTime = '2026-11-24T19:44:49Z'
const genericTime = '2026-11-24T19:44:51Z'
const toolTimes = 'Created At: 2026-11-25T03:44:50+08:00\nCompleted At: 2026-11-25T03:44:53+08:00\n'
const startMs = Date.parse(start)
let scratch: string

function row(type: string, step_index: number, fields: Record<string, unknown> = {}) {
  return { step_index, source: 'MODEL', type, status: 'DONE', created_at: start, ...fields }
}

function jsonl(rows: readonly unknown[]): string {
  return rows.map(value => JSON.stringify(value)).join('\n') + '\n'
}

function pathOf(root: string, id: string): string {
  return join(root, id, '.system_generated', 'logs', 'transcript.jsonl')
}

async function writeSession(rows: readonly unknown[] | string, id = 'native-session', root = scratch): Promise<string> {
  const path = pathOf(root, id)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, typeof rows === 'string' ? rows : jsonl(rows))
  return path
}

async function discovered(root = scratch): Promise<DiscoveredExternalSession> {
  const [session] = await adapter.discover({ root })
  expect(session).toBeDefined()
  return session
}

async function eventsOf(session: DiscoveredExternalSession): Promise<readonly CanonicalEvent[]> {
  const result = await adapter.readEvents(session)
  expect(result).not.toBeNull()
  return result?.events ?? []
}

function projectionEvents(events: readonly CanonicalEvent[]): (TimelineEvent & SessionEvent)[] {
  return events.map(({ timestamp, ...event }) => ({ ...event, time: timestamp })) as unknown as (TimelineEvent & SessionEvent)[]
}

const originalFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')

beforeEach(async () => {
  await mkdir('.tmp', { recursive: true })
  scratch = resolve(await mkdtemp(join('.tmp', 'external-antigravity-')))
  vi.mocked(open).mockClear()
})

afterEach(async () => {
  vi.mocked(open).mockReset()
  vi.mocked(homedir).mockReset()
  await rm(scratch, { recursive: true, force: true })
})

describe('Antigravity transcripts', () => {
  it('discovers the default brain and uses the first valid transcript date', async () => {
    vi.mocked(homedir).mockReturnValue(scratch)
    const root = join(scratch, '.gemini', 'antigravity-cli', 'brain')
    const transcript = await writeSession('garbled\n{}\n{"created_at":"invalid"}\n' + jsonl([row('USER_INPUT', 8)]), 'conversation-1', root)
    await writeSession([], 'bad..id', root)
    await mkdir(join(root, 'empty-dir'))
    await writeFile(join(root, 'auth.json'), '{"token":"fixture"}')
    const [session] = await adapter.discover({ root: '' })
    expect(adapter).toMatchObject({ harness: 'antigravity', version: 3 })
    expect(session).toMatchObject({ ref: transcript, meta: {
      id: 'ext:antigravity:conversation-1', createdAt: startMs, fidelity: 'full', cotFidelity: 'plaintext',
    } })
    expect(session.meta.updatedAt).toBeGreaterThanOrEqual(startMs)
    expect(vi.mocked(open).mock.calls.map(([path]) => path)).toEqual([transcript])
    expect(await adapter.discover({ root: join(root, 'missing') })).toEqual([])
    expect(await adapter.discover({ root: join(root, 'auth.json') })).toEqual([])
  })

  it('opens transcripts read-only when optional platform flags are unavailable', async () => {
    const path = await writeSession('')
    const { O_NOFOLLOW, O_NONBLOCK } = constants
    try {
      Object.assign(constants, { O_NOFOLLOW: undefined, O_NONBLOCK: undefined })
      expect((await discovered()).ref).toBe(path)
      expect(open).toHaveBeenCalledWith(path, constants.O_RDONLY)
    } finally {
      Object.assign(constants, { O_NOFOLLOW, O_NONBLOCK })
    }
  })

  it('uses integer filesystem timestamps and falls back to mtime for unavailable birthtime', async () => {
    const path = await writeSession('')
    await utimes(path, 1234.56789, 1234.56789)
    const mtime = Math.trunc((await lstat(path)).mtimeMs)
    for (const [birthtimeMs, createdAt] of [[123.875, 123], [0, mtime], [-1, mtime]]) {
      vi.mocked(open).mockImplementationOnce(async (...args) => {
        const file = await originalFs.open(...args)
        const info = await file.stat()
        vi.spyOn(file, 'stat').mockResolvedValueOnce(Object.assign(info, { birthtimeMs }))
        return file
      })
      const session = await discovered()
      expect(session.meta).toMatchObject({ createdAt, updatedAt: mtime })
      expect((await adapter.stat(session))?.revision.split(':')[1]).toBe(String(mtime))
    }
  })

  it('folds real transcript fields into usage, injections, tool activity and model headers', async () => {
    const records = [
      row('SYSTEM_MESSAGE', 1, { source: 'SYSTEM', content: 'Workspace instructions' }),
      row('USER_INPUT', 2, { source: 'USER_EXPLICIT', content: 'Update the project' }),
      row('PLANNER_RESPONSE', 3, {
        created_at: plannerTime,
        model: 'gemini-4-neon-xhigh', input_tokens: 15, cache_read_tokens: 60, output_tokens: 9,
        thinking: 'Inspect and update the project', content: 'Checking now',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: '"pnpm test"', toolSummary: '"Verify build"' } },
          { name: 'read_file', args: { Path: '"/project/README.md"', StartLine: '2', EndLine: '12' } },
          { name: 'write_file', args: { Path: '"/project/notes.txt"', Content: '"first\\nsecond"' } },
          { name: 'edit_file', args: { Path: '"/project/README.md"', Target: '"old"', Replacement: '"new"' } },
        ],
      }),
      row('GENERIC', 4, { created_at: genericTime, content: `${toolTimes}${toolTimes}Command exited with code 2.\nCommand output:\nfailure` }),
      row('GENERIC', 5, { content: 'Read output' }),
      row('GENERIC', 6, { content: 'Wrote notes' }),
      row('GENERIC', 7, { status: 'ERROR', error: 'Edit failed' }),
      row('GENERIC', 8, { content: 'Unpaired context' }),
      row('CHECKPOINT', 9, { input_tokens: 100, cache_read_tokens: 300, output_tokens: 55 }),
      row('PLANNER_RESPONSE', 10, { model: 'gemini-4-neon-xhigh', input_tokens: 0, cache_read_tokens: -1, output_tokens: 4.5 }),
      row('USER_INPUT', 11, { content: '' }),
      row('PLANNER_RESPONSE', 12, { model: 'gemini-4-neon-high', content: 'All set', input_tokens: 12, output_tokens: 3 }),
      row('PLANNER_RESPONSE', 12, { model: 'duplicate', input_tokens: 1000 }),
    ]
    const path = await writeSession(records)
    const session = await discovered()
    const result = await adapter.readEvents(session)
    expect(result?.revision).toBe((await adapter.stat(session))?.revision)
    const events = result?.events ?? []
    expect(events.map(event => event.seq)).toEqual(Array.from({ length: events.length }, (_, index) => index))
    expect(events.find(event => event.type === 'tool/result')).toMatchObject({
      timestamp: Date.parse('2026-11-24T19:44:53Z'), data: { step: 3 },
    })
    expect(events.filter(event => event.type === 'tool/call')).toContainEqual(expect.objectContaining({
      data: expect.objectContaining({ name: 'read', arguments: '{"StartLine":2,"EndLine":12,"path":"/project/README.md"}' }),
    }))
    for (const event of events) {
      assertPlainJson(event)
      expect(event).not.toHaveProperty('sourceEventSeqs')
    }
    const log = projectionEvents(events)
    expect(foldSurface(log).nodes).toEqual(events.filter(event => event.surfaceOp === 'append').map(event => event.seq))
    const assistant = log.find(event => event.type === 'assistant/message')
    expect(assistant?.data.message.content.filter(block => block.type === 'tool-call')).toEqual(
      log.filter(event => event.type === 'tool/call').map(({ data }) => ({
        type: 'tool-call', id: data.callId, name: data.name, arguments: data.arguments,
      })),
    )
    const { state } = driveTimeline(log)
    expect(state).toMatchObject({ humanInputs: 2, model: 'gemini-4-neon-high', provider: 'google' })
    expect(state.requests.map(request => request.prompt)).toEqual([75, 0, 12])
    expect(state.cost?.google['gemini-4-neon-xhigh']?.peak).toEqual({ uncached: 15, cacheRead: 60, cacheWrite: 0, output: 9 })
    expect(state.surface.filter(node => node.cat === 'inject')).toHaveLength(2)
    expect(state.surface.find(node => node.reasoning !== undefined)?.reasoning).toBeGreaterThan(0)
    expect(state.commands).toMatchObject([{ status: 'failed', exit: 2, cmd: 'pnpm test' }])
    expect(state.fileOps).toMatchObject([
      { kind: 'read', path: '/project/README.md' },
      { kind: 'write', path: '/project/notes.txt', added: 2 },
      { kind: 'write', path: '/project/README.md', added: 1, removed: 1, err: true },
    ])

    const activity = createContextActivityDefinition()
    expect(Object.values(log.reduce(activity.apply, activity.init()).days)).toMatchObject([{
      turns: 2, requests: 3, tokens: 99, toolCalls: 4, tools: { bash: { n: 1 } }, cmds: { pnpm: { n: 1 } },
    }])
    const headers = createContextHeadersDefinition()
    expect(log.reduce(headers.apply, headers.init()).headers).toHaveLength(2)
    await appendFile(path, jsonl([row('PLANNER_RESPONSE', 13, { output_tokens: 5 })]))
    expect((await adapter.stat(session))?.revision).not.toBe(result?.revision)
  })

  it('keeps tool associations across skipped rows and preserves background and error states', async () => {
    const rows = [
      row('GENERIC', 0, { created_at: 'unreported', content: 'Initial context' }),
      row('PLANNER_RESPONSE', 1, { tool_calls: [null, { name: '' }, { name: 'run_command' }, { name: 'custom', args: { a: 'null', b: 1, c: '"partial', d: 'bare' } }] }),
      row('GENERIC', 3, { content: 'Malformed call result' }),
      row('GENERIC', 4, { status: 'RUNNING', content: 'Background task' }),
      row('GENERIC', 5, { error: 'Runtime failure' }),
      row('GENERIC', 6, { source: 'SYSTEM', content: 'System context' }),
      row('PLANNER_RESPONSE', 7, { model: 'gemini', tool_calls: [{ name: 'run_command', args: { CommandLine: '"ls"' } }] }),
      row('GENERIC', 8, { status: 'RUNNING', content: 'Background task' }),
      row('USER_INPUT', 9, { content: 'new turn' }),
      row('GENERIC', 10, { content: 'Unpaired after new turn' }),
      { type: 'USER_INPUT', created_at: 'invalid', content: 'Missing step and date' },
    ]
    await writeSession(jsonl(rows).trimEnd() + '\n{\n[1,2]\nnull\n{"type":')
    const events = await eventsOf(await discovered())
    expect(events[0]).toMatchObject({ type: 'developer/message', timestamp: startMs })
    expect(events.filter(event => event.type === 'developer/message')).toHaveLength(4)
    expect(events.filter(event => event.type === 'tool/result')).toHaveLength(3)
    expect(events.filter(event => event.type === 'tool/call').map(event => event.data)).toContainEqual(
      expect.objectContaining({ step: 1, name: 'custom', arguments: '{"a":null,"b":1,"c":"partial","d":"bare"}' }),
    )
    const log = projectionEvents(events)
    expect(driveTimeline(log).state.commands).toMatchObject([{ cmd: 'ls', status: 'running', background: true }])
    expect(events.at(-1)).toMatchObject({ timestamp: startMs, type: 'user/message', data: { id: 'antigravity:11' } })
  })

  it('keeps a command error when the transcript supplies no output or exit report', async () => {
    await writeSession([
      row('PLANNER_RESPONSE', 0, { tool_calls: [{ name: 'run_command', args: { CommandLine: '"bad command"' } }, null] }),
      row('GENERIC', 1, { status: 'ERROR', error: 'Execution failed' }),
    ])
    const session = await discovered()
    expect(driveTimeline(projectionEvents(await eventsOf(session))).state.commands).toMatchObject([
      { cmd: 'bad command', status: 'failed' },
    ])
    await expect(adapter.readContent(session, { nodeId: 'antigravity:1', maxChars: 150 })).resolves.toEqual({
      blocks: [{ kind: 'tool-call', text: '{"name":"run_command","args":{"CommandLine":"bad command"}}' }],
      truncated: false,
    })
  })

  it('cleans user prompts in the fold and recovered content while preserving an empty wrapper', async () => {
    const wrap = (prompt: string) => '<USER_REQUEST>\r\n' + prompt + '\r\n</USER_REQUEST>\r\n'
      + '<ADDITIONAL_METADATA>\r\nWorkspace details\r\n</ADDITIONAL_METADATA>\r\n'
      + '<USER_SETTINGS_CHANGE>Updated settings</USER_SETTINGS_CHANGE>'
    const empty = wrap('  ')
    const compact = row('USER_INPUT', 0, { content: wrap('Update the project'), truncated_fields: ['content'] })
    const path = await writeSession([compact, row('USER_INPUT', 1, { content: empty })])
    await writeFile(join(dirname(path), 'transcript_full.jsonl'), jsonl([
      { ...compact, content: wrap('Update the project\nRun the tests'), truncated_fields: [] },
    ]))
    const session = await discovered()
    const events = await eventsOf(session)
    expect(driveTimeline(projectionEvents(events)).state.surface[0]).toMatchObject({ cat: 'user', text: 'Update the project' })
    expect(events[1].data).toMatchObject({ content: [{ type: 'text', text: empty }] })
    await expect(adapter.readContent(session, { seq: 0, maxChars: 100 })).resolves.toEqual({
      blocks: [{ kind: 'text', text: 'Update the project\nRun the tests' }], truncated: false,
    })
  })

  it('times tool settlement, a missing result before the next planner step, and an incomplete final step', async () => {
    const at = (seconds: number) => new Date(startMs + seconds * 1000).toISOString()
    const tool_calls = [{ name: 'custom' }, { name: 'custom' }]
    await writeSession([
      row('USER_INPUT', 0, { content: 'Run the checks' }),
      row('PLANNER_RESPONSE', 1, { created_at: at(2), model: 'gemini', tool_calls }),
      row('GENERIC', 2, { created_at: at(3), content: 'Created At: ' + at(2) + '\nCompleted At: ' + at(6) }),
      row('GENERIC', 3, { created_at: at(4), content: 'Created At: ' + at(2) + '\nCompleted At: ' + at(5) }),
      row('PLANNER_RESPONSE', 4, { created_at: at(8), tool_calls }),
      row('GENERIC', 5, { created_at: at(10), content: 'First complete' }),
      row('PLANNER_RESPONSE', 6, { created_at: at(13), tool_calls }),
      row('USER_INPUT', 7, { created_at: at(14), content: 'Run the follow-up' }),
      row('PLANNER_RESPONSE', 8, { created_at: at(19), tool_calls }),
    ])
    const events = await eventsOf(await discovered())
    expect(events.filter(event => event.type.startsWith('step/')).map(({ type, timestamp, data }) => [type, timestamp - startMs, data])).toEqual([
      ['step/start', 0, { turn: 1, step: 1 }], ['step/end', 6000, { turn: 1, step: 1 }],
      ['step/start', 6000, { turn: 1, step: 4 }], ['step/end', 10000, { turn: 1, step: 4 }],
      ['step/start', 10000, { turn: 1, step: 6 }], ['step/end', 13000, { turn: 1, step: 6 }],
      ['step/start', 14000, { turn: 2, step: 8 }], ['step/end', 19000, { turn: 2, step: 8 }],
    ])
    const { state } = driveTimeline(projectionEvents(events))
    expect(state.requests.map(request => request.activeMs)).toEqual([6000, 4000, 3000, 5000])
    expect(state.timing).toMatchObject({ wallMs: 18_000, toolsMs: 9000, toolBusyMs: 6000, toolCalls: 3 })
  })

  it('extracts native child identities from invocation and swarm results', async () => {
    const child = '{\n  "conversationId": "child-one",\n  "workspaceUris": []\n}'
    await writeSession([
      row('PLANNER_RESPONSE', 0, { tool_calls: [
        { name: 'invoke_subagent', args: { Role: '"Reviewer"' } }, { name: 'swarm' }, { name: 'swarm' },
        { name: 'invoke_subagent' }, { name: 'swarm' },
      ] }),
      row('GENERIC', 1, { content: `${toolTimes}${toolTimes}Created the following subagent:\n${child}\n\nAdditional instructions` }),
      row('GENERIC', 2, { content: JSON.stringify({ agents: [null, {}, { conversationId: '../secret' },
        { conversationId: 'child-two', name: 'Builder' }, { conversationId: 'child-two' }, { conversationId: 'child-three' }] }) }),
      row('GENERIC', 3, { content: 'Tool returned no child' }),
      row('GENERIC', 4, { status: 'ERROR', content: child }),
      row('GENERIC', 5, { content: JSON.stringify({ models: ['neon'] }) }),
    ])
    const events = await eventsOf(await discovered())
    expect(events.filter(event => event.type === 'subagent/catalog').map(event => event.data)).toMatchObject([
      { childId: 'ext:antigravity:child-one', childCreatedAt: Date.parse('2026-11-24T19:44:53Z'), label: 'Reviewer', mode: 'external' },
      { childId: 'ext:antigravity:child-two', name: 'Builder', mode: 'external' },
      { childId: 'ext:antigravity:child-three', name: 'swarm', mode: 'external' },
    ])
  })

  it('reopens the same physical line on demand and clips the combined block budget', async () => {
    const first = row('USER_INPUT', 3, { content: 'prompt' })
    const compact = row('PLANNER_RESPONSE', 4, {
      created_at: plannerTime, thinking: 'cut', content: 'short', tool_calls: [{ name: 'custom', args: { payload: '"pre' } }, null],
      truncated_fields: ['thinking', 'tool_calls'],
    })
    const transcript = await writeSession(jsonl([first]) + '\n{\n' + JSON.stringify(compact))
    const full = join(dirname(transcript), 'transcript_full.jsonl')
    const giant = '🙂'.repeat(80_000)
    await writeFile(full, jsonl([{ ...first, content: giant }, null, [], { ...compact, truncated_fields: [], content: 'unrelated',
      thinking: 'reasoning', tool_calls: [{ name: 'custom', args: { payload: JSON.stringify(giant) } }],
    }]))
    const session = await discovered()
    const events = await eventsOf(session)
    expect(vi.mocked(open).mock.calls.every(([path]) => path === transcript)).toBe(true)
    const seq = events.find(event => event.type === 'assistant/message')?.seq
    const [message, tool, user] = await Promise.all([
      adapter.readContent(session, { seq, nodeId: 'antigravity:4', maxChars: 21 }),
      adapter.readContent(session, { nodeId: 'antigravity:4:0', maxChars: giant.length + 100 }),
      adapter.readContent(session, { seq: 0, maxChars: 6 }),
    ])
    expect(message).toEqual({ blocks: [
      { kind: 'reasoning', text: 'reasoning' }, { kind: 'text', text: 'short' }, { kind: 'tool-call', text: '{"name"' },
    ], truncated: true })
    expect(tool).toEqual({ blocks: [{ kind: 'tool-call', text: JSON.stringify({ name: 'custom', args: { payload: giant } }) }], truncated: false })
    expect(user).toEqual({ blocks: [{ kind: 'text', text: 'prompt' }], truncated: false })
    expect(vi.mocked(open).mock.calls.filter(([path]) => path === full)).toHaveLength(2)
    await expect(adapter.readContent(session, { seq, maxChars: 9 })).resolves.toEqual({
      blocks: [{ kind: 'reasoning', text: 'reasoning' }], truncated: true,
    })
    await expect(adapter.readContent(session, { seq: 0, nodeId: 'antigravity:4', maxChars: 10 })).resolves.toBeNull()
    await expect(adapter.readContent(session, { nodeId: 'absent', maxChars: 10 })).resolves.toBeNull()
    await expect(adapter.readContent(session, { maxChars: 10 })).resolves.toBeNull()
    vi.mocked(open).mockClear()
    for (const maxChars of [0, -1, 0.5, Infinity]) {
      await expect(adapter.readContent(session, { seq: 0, maxChars })).resolves.toBeNull()
    }
    expect(open).not.toHaveBeenCalled()
  })

  it('skips oversized transcript rows and preserves physical line numbers for content lookup', async () => {
    const payload = 'x'.repeat(8 * 1024 * 1024)
    const oversized = row('USER_INPUT', 0, { content: payload, created_at: genericTime })
    const compact = row('USER_INPUT', 1, { content: 'preview', truncated_fields: ['content'] })
    const suffix = row('USER_INPUT', 2, { content: payload })
    const path = await writeSession(jsonl([oversized, compact]) + JSON.stringify(suffix))
    const full = join(dirname(path), 'transcript_full.jsonl')
    await writeFile(full, jsonl([oversized, { ...compact, content: 'recovered', truncated_fields: [] }]))
    const session = await discovered()
    expect(session.meta.createdAt).toBe(startMs)
    expect(await eventsOf(session)).toMatchObject([{ seq: 0, type: 'user/message', data: { id: 'antigravity:2' } }])
    const query = { nodeId: 'antigravity:2', maxChars: 20 }
    await expect(adapter.readContent(session, query)).resolves.toEqual({
      blocks: [{ kind: 'text', text: 'recovered' }], truncated: false,
    })
    await writeFile(full, jsonl([oversized, { ...compact, content: payload, truncated_fields: [] }]))
    await expect(adapter.readContent(session, query)).resolves.toEqual({
      blocks: [{ kind: 'text', text: 'preview' }], truncated: true,
    })
  })

  it('falls back to compact content when full fields are missing, unsafe, mismatched or still truncated', async () => {
    const compact = row('PLANNER_RESPONSE', 5, { thinking: 'small', content: 'cut', truncated_fields: ['thinking', 'content', 'tool_calls'],
      tool_calls: [{ name: 'custom' }],
    })
    const path = await writeSession(jsonl([compact]) + '{broken')
    const full = join(dirname(path), 'transcript_full.jsonl')
    const session = await discovered()
    const query = { nodeId: 'antigravity:1', maxChars: 1000 }
    const compactResult = { blocks: [{ kind: 'reasoning', text: 'small' }, { kind: 'text', text: 'cut' },
      { kind: 'tool-call', text: '{"name":"custom","args":{}}' }], truncated: true }
    await expect(adapter.readContent(session, query)).resolves.toEqual(compactResult)
    for (const rows of [[], [null, compact], [{ ...compact, type: 'GENERIC' }], [{ ...compact, step_index: 6 }],
      [{ ...compact, created_at: genericTime }], [{ ...compact, truncated_fields: [], content: null, thinking: 5, tool_calls: null }]]) {
      await writeFile(full, jsonl(rows))
      await expect(adapter.readContent(session, query)).resolves.toEqual(compactResult)
    }
    await writeFile(full, jsonl([{ ...compact, truncated_fields: ['thinking'], thinking: 'incomplete', content: 'recovered', tool_calls: [] }]))
    await expect(adapter.readContent(session, query)).resolves.toEqual({ blocks: [
      { kind: 'reasoning', text: 'small' }, { kind: 'text', text: 'recovered' },
    ], truncated: true })
    await expect(adapter.readContent(session, { nodeId: 'antigravity:1:0', maxChars: 1000 })).resolves.toEqual({ blocks: [
      { kind: 'tool-call', text: '{"name":"custom","args":{}}' },
    ], truncated: true })
    await rm(full)
    const credential = join(scratch, 'credential.json')
    await writeFile(credential, jsonl([{ ...compact, content: 'secret' }]))
    await symlink(credential, full)
    await expect(adapter.readContent(session, query)).resolves.toEqual(compactResult)
    expect(vi.mocked(open).mock.calls.some(([name]) => name === credential)).toBe(false)
  })

  it('rejects forged paths, linked or special files, and directories swapped after discovery', async () => {
    const transcript = await writeSession([row('USER_INPUT', 0, { content: 'fixture' })])
    const session = await discovered()
    const target = join(scratch, 'credential.json')
    await writeFile(target, 'secret fixture')
    const linkedTranscript = pathOf(scratch, 'linked')
    const hardlinkedTranscript = pathOf(scratch, 'hardlinked')
    const fifo = pathOf(scratch, 'fifo')
    for (const path of [linkedTranscript, hardlinkedTranscript, fifo]) await mkdir(dirname(path), { recursive: true })
    await symlink(target, linkedTranscript)
    await symlink(join(scratch, 'native-session'), join(scratch, 'linked-dir'), 'dir')
    await link(target, hardlinkedTranscript)
    if (process.platform !== 'win32') execFileSync('mkfifo', [fifo])
    expect(await adapter.discover({ root: scratch })).toEqual([session])
    for (const invalid of [
      { ...session, ref: target }, { ...session, ref: `${dirname(transcript)}/../logs/transcript.jsonl` },
      { ...session, meta: { ...session.meta, id: 'ext:antigravity:other' as const } },
      { ...session, ref: join(scratch, 'native-session', 'logs', 'logs', 'transcript.jsonl') },
      { ...session, ref: join(scratch, 'native-session', '.system_generated', 'other', 'transcript.jsonl') },
      { ...session, ref: join(dirname(transcript), 'other.jsonl') },
    ]) {
      await expect(adapter.stat(invalid)).resolves.toBeNull()
      await expect(adapter.readEvents(invalid)).resolves.toBeNull()
      await expect(adapter.readContent(invalid, { seq: 0, maxChars: 20 })).resolves.toBeNull()
    }
    const alternate = join(scratch, 'alternate')
    await mkdir(alternate)
    await writeFile(join(alternate, 'transcript.jsonl'), jsonl([row('USER_INPUT', 0, { content: 'secret fixture' })]))
    await rm(dirname(transcript), { recursive: true })
    await symlink(alternate, dirname(transcript), 'dir')
    await expect(adapter.stat(session)).resolves.toBeNull()
    await expect(adapter.readEvents(session)).resolves.toBeNull()
    await expect(adapter.readContent(session, { seq: 0, maxChars: 20 })).resolves.toBeNull()
    expect(vi.mocked(open).mock.calls.every(([path]) => path === transcript)).toBe(true)
  })

  it('returns an empty log for an empty transcript and degrades for unreadable or changing files', async () => {
    const path = await writeSession('')
    const session = await discovered()
    expect(await eventsOf(session)).toEqual([])
    expect(await adapter.readContent(session, { seq: 0, maxChars: 10 })).toBeNull()
    vi.mocked(open).mockRejectedValueOnce(Object.assign(new Error('Access denied'), { code: 'EACCES' }))
    expect(await adapter.readEvents(session)).toBeNull()
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      await writeFile(path, jsonl([row('USER_INPUT', 0, { content: 'first update' })]))
      return originalFs.open(...args)
    })
    expect(await adapter.readEvents(session)).toBeNull()
    const [first, second] = await Promise.all([adapter.readEvents(session), adapter.readEvents(session)])
    expect(first?.events).toHaveLength(1)
    expect(first).toEqual(second)

    const full = join(dirname(path), 'transcript_full.jsonl')
    const truncated = row('USER_INPUT', 0, { content: 'cut', truncated_fields: ['content'] })
    await writeFile(path, jsonl([truncated]))
    await writeFile(full, jsonl([{ ...truncated, content: 'full', truncated_fields: [] }]))
    vi.mocked(open).mockImplementationOnce(originalFs.open).mockImplementationOnce(async (...args) => {
      await appendFile(path, jsonl([row('SYSTEM_MESSAGE', 1, { content: 'late update' })]))
      return originalFs.open(...args)
    })
    expect(await adapter.readContent(session, { seq: 0, maxChars: 30 })).toBeNull()
    expect(await eventsOf(session)).toHaveLength(2)
    vi.mocked(open).mockImplementationOnce(originalFs.open).mockImplementationOnce(async (...args) => {
      await rm(path)
      return originalFs.open(...args)
    })
    expect(await adapter.readContent(session, { seq: 0, maxChars: 30 })).toBeNull()
  })

  it('honors pre-aborted and in-flight requests', async () => {
    await writeSession([row('USER_INPUT', 0, { content: 'fixture' })])
    const session = await discovered()
    const control = new AbortController()
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const file = await originalFs.open(...args)
      control.abort()
      return file
    })
    expect(await adapter.readEvents(session, { signal: control.signal })).toBeNull()
    expect(await adapter.readEvents(session, { signal: control.signal })).toBeNull()
    expect(await eventsOf(session)).toHaveLength(1)
  })

  it('catalogs direct codex exec subagents across sync, background SYSTEM_MESSAGE, resume, and truncated tool calls', async () => {
    const syncId = '01a26bbb-065a-7231-a883-41d648fec76b'
    const bgId = '01a26bda-c3ae-7241-b550-98af7ca2b876'
    const resumeId = '01a2080a-1902-72f0-97ad-66e3d8b8c76d'
    await writeSession([
      row('PLANNER_RESPONSE', 0, {
        created_at: '2026-04-01T00:00:01.000Z',
        tool_calls: [
          {
            name: 'run_command',
            args: {
              CommandLine: JSON.stringify('codex exec -m gpt-6.2-sol "Audit phase 0"'),
              toolSummary: JSON.stringify('Phase 0 Codex'),
            },
          },
          {
            name: 'run_command',
            args: {
              CommandLine: '"codex exec \\\\\\n  -m gpt-6.2-sol \\\\\\n  -o /tmp/phase1_op.md \\\\\\n  \\"Run phase 1\\twith\\\\quote',
              toolSummary: JSON.stringify('Phase 1A Codex'),
            },
          },
          {
            name: 'run_command',
            args: {
              CommandLine: JSON.stringify(`codex exec resume ${resumeId} "Fix the review finding"`),
            },
          },
          {
            name: 'run_command',
            args: {
              CommandLine: JSON.stringify('codex --help && codex --version'),
            },
          },
        ],
      }),
      row('GENERIC', 1, {
        created_at: '2026-04-01T00:00:10.000Z',
        content: `Created At: 2026-04-01T00:00:01Z\nCompleted At: 2026-04-01T00:00:10Z\nCommand exited with code 0.\n\nCommand output:\nOpenAI Codex v0.166.0\nmodel: gpt-6.2-sol\nsession id: ${syncId}\nDone\ntokens used\n12,345`,
      }),
      row('GENERIC', 2, {
        status: 'RUNNING',
        created_at: '2026-04-01T00:00:02.000Z',
        content: 'Created At: 2026-04-01T00:00:02Z\nTool is running as a background task with task id: conversation-1/task-2',
      }),
      row('GENERIC', 3, {
        created_at: '2026-04-01T00:00:12.000Z',
        content: 'Created At: 2026-04-01T00:00:03Z\nCompleted At: 2026-04-01T00:00:12Z\nCommand exited with code 0.\n\nCommand output:\nFixed.',
      }),
      row('GENERIC', 4, {
        created_at: '2026-04-01T00:00:04.000Z',
        content: 'Command exited with code 0.\nusage: codex',
      }),
      row('SYSTEM_MESSAGE', 5, {
        created_at: '2026-04-01T00:01:00.000Z',
        content: `<SYSTEM_MESSAGE>\n[Message] content=Task id "conversation-1/task-2" finished with result:\nCommand exited with code 0.\n\nCommand output:\nmodel: gpt-6.2-sol\nsession id: ${bgId}\nAll passed\ntokens used\n201,028\n</SYSTEM_MESSAGE>`,
      }),
      row('PLANNER_RESPONSE', 6, {
        created_at: '2026-04-01T00:01:05.000Z',
        tool_calls: [{
          name: 'run_command',
          args: { CommandLine: JSON.stringify(`codex exec resume ${bgId} "Follow up"`) },
        }],
      }),
      row('GENERIC', 7, {
        created_at: '2026-04-01T00:01:15.000Z',
        content: `Command exited with code 0.\nsession id: ${bgId}\nUpdated.`,
      }),
      row('PLANNER_RESPONSE', 8, {
        created_at: '2026-04-01T00:01:20.000Z',
        tool_calls: [{
          name: 'run_command',
          args: { CommandLine: '"codex exec \\"line\\r\\b\\f\\/\\u0026tail' },
        }],
      }),
      row('GENERIC', 9, {
        status: 'RUNNING',
        created_at: '2026-04-01T00:01:21.000Z',
        content: 'Tool is running as a background task with task id: conversation-1/task-9',
      }),
      row('SYSTEM_MESSAGE', 10, {
        created_at: '2026-04-01T00:01:30.000Z',
        content: '<SYSTEM_MESSAGE>\nTask id "conversation-1/task-9" finished with result:\nCommand exited with code 1.\nNo session id emitted\n</SYSTEM_MESSAGE>',
      }),
      row('SYSTEM_MESSAGE', 11, {
        created_at: '2026-04-01T00:01:31.000Z',
        content: 'Unrelated notice',
      }),
      row('PLANNER_RESPONSE', 12, {
        created_at: '2026-04-01T00:01:40.000Z',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: JSON.stringify('codex exec "No task id"') } },
          { name: 'run_command', args: { CommandLine: JSON.stringify('codex exec "Pending bg"') } },
        ],
      }),
      row('GENERIC', 13, {
        status: 'RUNNING',
        created_at: '2026-04-01T00:01:41.000Z',
        content: 'Still starting without task id line',
      }),
      row('GENERIC', 14, {
        status: 'RUNNING',
        created_at: '2026-04-01T00:01:42.000Z',
        content: 'Tool is running as a background task with task id: conversation-1/task-14',
      }),
      row('SYSTEM_MESSAGE', 15, {
        created_at: '2026-04-01T00:01:45.000Z',
        content: 'Task id "conversation-1/task-unknown" finished with result:\nOK',
      }),
      row('SYSTEM_MESSAGE', 16, {
        created_at: '2026-04-01T00:01:46.000Z',
        content: 'Plain system message while bg pending',
      }),
      row('SYSTEM_MESSAGE', 17, {
        created_at: '2026-04-01T00:01:47.000Z',
        content: `Task id "conversation-1/task-14" finished with result:\nCommand exited with code 0.\nsession id: ${bgId}\nDuplicate bg`,
      }),
    ])
    const events = await eventsOf(await discovered())
    const catalogs = events.filter(event => event.type === 'subagent/catalog').map(event => event.data)
    expect(catalogs).toEqual([
      {
        version: 3,
        childId: `ext:codex:${syncId}`,
        childCreatedAt: Date.parse('2026-04-01T00:00:01.000Z'),
        dispatchedAt: Date.parse('2026-04-01T00:00:01.000Z'),
        mode: 'external',
        origin: 'cli',
        name: 'Phase 0 Codex',
        label: 'Phase 0 Codex',
        provider: 'codex',
        model: 'gpt-6.2-sol',
      },
      {
        version: 3,
        childId: `ext:codex:${resumeId}`,
        childCreatedAt: Date.parse('2026-04-01T00:00:01.000Z'),
        dispatchedAt: Date.parse('2026-04-01T00:00:01.000Z'),
        mode: 'external',
        origin: 'cli',
        name: 'Fix the review finding',
        label: 'Fix the review finding',
        provider: 'codex',
      },
      {
        version: 3,
        childId: `ext:codex:${bgId}`,
        childCreatedAt: Date.parse('2026-04-01T00:00:01.000Z'),
        dispatchedAt: Date.parse('2026-04-01T00:00:01.000Z'),
        mode: 'external',
        origin: 'cli',
        name: 'Phase 1A Codex',
        label: 'Phase 1A Codex',
        provider: 'codex',
        model: 'gpt-6.2-sol',
      },
    ])
  })

  it('attributes non-Gemini models to their family vendor while keeping google as fallback', async () => {
    await writeSession([
      row('PLANNER_RESPONSE', 1, { model: 'claude-opus-5-5', content: 'Hi' }),
      row('PLANNER_RESPONSE', 2, { model: 'custom-internal', content: 'Bye' }),
    ])
    const events = await eventsOf(await discovered())
    const headers = events.filter(entry => entry.type === 'request/header').map(entry => (entry.data as { header: { config: unknown } }).header.config)
    expect(headers).toEqual([
      { model: 'claude-opus-5-5', provider: 'anthropic' },
      { model: 'custom-internal', provider: 'google' },
    ])
  })
})
