import { Buffer } from 'node:buffer'
import { describe, expect, it, vi } from 'vitest'
import { createInspectEvidenceTool, EVIDENCE_VIEWS, INSPECT_EVIDENCE_TOOL_NAME, type InspectEvidenceDeps } from '../../src/host/agent/inspectEvidenceTool'

function fixture() {
  const deps = {
    deltaOf: vi.fn<InspectEvidenceDeps['deltaOf']>().mockResolvedValue({ added: [{ id: 'node-1', tokens: 5 }] }),
    stepOf: vi.fn<InspectEvidenceDeps['stepOf']>().mockResolvedValue({ seq: 12, usage: { output: 42 } }),
    eventsOf: vi.fn<InspectEvidenceDeps['eventsOf']>().mockResolvedValue({ items: [{ seq: 26 }], total: 3, nextCursor: 17 }),
    commandsOf: vi.fn<InspectEvidenceDeps['commandsOf']>().mockResolvedValue({ items: [{ seq: 8, exitCode: 0 }] }),
    fleetBranchOf: vi.fn<InspectEvidenceDeps['fleetBranchOf']>().mockResolvedValue({ title: 'Review', completed: true }),
  }
  return { deps, tool: createInspectEvidenceTool(deps) }
}

function assertBounded(value: unknown, maxChars: number): void {
  const json = JSON.stringify(value)
  expect(json.length).toBeLessThanOrEqual(maxChars)
  expect(Buffer.byteLength(json)).toBeLessThanOrEqual(maxChars)
  expect(JSON.parse(json)).toStrictEqual(value)
}

describe('context_inspect_evidence', () => {
  it('declares a read-only tool with a structured output and JSON text rendering', () => {
    const { tool } = fixture()
    expect(tool.name).toBe(INSPECT_EVIDENCE_TOOL_NAME)
    expect(tool.name).toBe('context_inspect_evidence')
    expect(tool.timeoutMs).toBe(15_000)
    expect(tool.isConcurrencySafe()).toBe(true)
    expect(tool.parameters).toMatchObject({
      type: 'object',
      required: ['sessionId', 'view'],
      additionalProperties: false,
      properties: {
        view: { enum: EVIDENCE_VIEWS },
        baseSeq: { oneOf: [{ type: 'integer' }, { type: 'null' }], default: null },
        limit: { default: 20 },
        maxChars: { default: 10_000 },
      },
    })
    expect(tool.output.schema).toMatchObject({ type: 'object', required: ['ok', 'sessionId', 'view', 'truncated'] })
    expect(tool.output.render({}, { ok: true })).toStrictEqual([{ type: 'text', text: '{"ok":true}' }])
  })

  it.each([
    [{}, null],
    [{ baseSeq: null }, null],
    [{ baseSeq: 0 }, 0],
  ])('reads a delta at the given sequence with baseline %j', async (options, baseSeq) => {
    const { deps, tool } = fixture()
    const sessionId = 'native-1'
    const view = 'delta'
    const data = { added: [{ id: 'node-1', tokens: 5 }] }
    await expect(tool.execute({ sessionId, view, seq: 14, ...options }, {}))
      .resolves.toStrictEqual({ ok: true, sessionId, view, truncated: false, data })
    expect(deps.deltaOf).toHaveBeenCalledExactlyOnceWith(sessionId, 14, baseSeq, undefined)
    for (const other of [deps.stepOf, deps.eventsOf, deps.commandsOf, deps.fleetBranchOf]) expect(other).not.toHaveBeenCalled()
  })

  it('reads a step in an external session and accepts the largest safe sequence', async () => {
    const { deps, tool } = fixture()
    const sessionId = 'ext:codex@workstation:run-1'
    const view = 'step'
    const seq = Number.MAX_SAFE_INTEGER
    const signal = new AbortController().signal
    await expect(tool.execute({ sessionId, view, seq }, { signal }))
      .resolves.toStrictEqual({ ok: true, sessionId, view, truncated: false, data: { seq: 12, usage: { output: 42 } } })
    expect(deps.stepOf).toHaveBeenCalledExactlyOnceWith(sessionId, seq, signal)
  })

  it('reads a child branch with its explicit external session ID', async () => {
    const { deps, tool } = fixture()
    const sessionId = 'root'
    const view = 'fleet-branch'
    const childSessionId = 'ext:paseo:worker-1'
    await expect(tool.execute({ sessionId, view, childSessionId }, {}))
      .resolves.toStrictEqual({ ok: true, sessionId, view, truncated: false, data: { title: 'Review', completed: true } })
    expect(deps.fleetBranchOf).toHaveBeenCalledExactlyOnceWith(sessionId, childSessionId, undefined)
  })

  it('pages events using inclusive sequence bounds and an unchanged cursor', async () => {
    const { deps, tool } = fixture()
    const sessionId = 'native-1'
    const view = 'events'
    await expect(tool.execute({ sessionId, view }, {})).resolves.toStrictEqual({
      ok: true, sessionId, view, truncated: false, data: [{ seq: 26 }], total: 3, nextCursor: 17,
    })
    expect(deps.eventsOf).toHaveBeenNthCalledWith(1, sessionId, { limit: 20 }, undefined)
    const options = { fromSeq: 0, toSeq: 80, cursor: 17, limit: 100 }
    deps.eventsOf.mockResolvedValueOnce({ items: [], total: 0 })
    await expect(tool.execute({ sessionId, view, ...options }, {}))
      .resolves.toStrictEqual({ ok: true, sessionId, view, truncated: false, data: [], total: 0 })
    expect(deps.eventsOf).toHaveBeenNthCalledWith(2, sessionId, options, undefined)
  })

  it('uses an exclusive beforeSeq for commands and preserves a zero next cursor', async () => {
    const { deps, tool } = fixture()
    const sessionId = 'native-1'
    const view = 'commands'
    await expect(tool.execute({ sessionId, view }, {}))
      .resolves.toStrictEqual({ ok: true, sessionId, view, truncated: false, data: [{ seq: 8, exitCode: 0 }] })
    expect(deps.commandsOf).toHaveBeenNthCalledWith(1, sessionId, { limit: 20 }, undefined)
    deps.commandsOf.mockResolvedValueOnce({ items: [], nextCursor: 0 })
    await expect(tool.execute({ sessionId, view, cursor: 0, limit: 1 }, {}))
      .resolves.toStrictEqual({ ok: true, sessionId, view, truncated: false, data: [], nextCursor: 0 })
    expect(deps.commandsOf).toHaveBeenNthCalledWith(2, sessionId, { beforeSeq: 0, limit: 1 }, undefined)
  })

  it.each([
    [null, 'must be an object'],
    [[], 'must be an object'],
    [{ unexpected: true }, 'Unknown evidence inspection argument'],
    [{ sessionId: '' }, 'sessionId'],
    [{ sessionId: 44 }, 'sessionId'],
    [{ sessionId: 'ext:unknown:abc' }, 'sessionId'],
    [{ sessionId: 'session' }, 'evidence view'],
    [{ sessionId: 'session', view: 'history' }, 'evidence view'],
  ])('rejects malformed arguments %j before reading', async (args, message) => {
    const { deps, tool } = fixture()
    await expect(tool.execute(args, {})).rejects.toThrow(message)
    for (const read of Object.values(deps)) expect(read).not.toHaveBeenCalled()
  })

  it.each([
    [{ view: 'delta' }, 'seq'],
    [{ view: 'delta', seq: -1 }, 'seq'],
    [{ view: 'step', seq: -0 }, 'seq'],
    [{ view: 'step', seq: Number.MAX_SAFE_INTEGER + 1 }, 'seq'],
    [{ view: 'step', seq: 2.5 }, 'seq'],
    [{ view: 'delta', seq: 5, baseSeq: '3' }, 'baseSeq'],
    [{ view: 'events', fromSeq: 14, toSeq: 12 }, 'fromSeq must be at most toSeq'],
    [{ view: 'events', fromSeq: null }, 'fromSeq'],
    [{ view: 'events', toSeq: Number.NaN }, 'toSeq'],
    [{ view: 'events', cursor: -1 }, 'cursor'],
    [{ view: 'commands', cursor: '2' }, 'cursor'],
    [{ view: 'fleet-branch' }, 'childSessionId'],
    [{ view: 'fleet-branch', childSessionId: 'ext:claude:../' }, 'childSessionId'],
    [{ view: 'events', limit: 0 }, 'limit'],
    [{ view: 'events', limit: 101 }, 'limit'],
    [{ view: 'events', limit: 4.5 }, 'limit'],
    [{ view: 'events', maxChars: '1000' }, 'maxChars'],
    [{ view: 'events', maxChars: 999 }, 'maxChars'],
    [{ view: 'commands', maxChars: 20_001 }, 'maxChars'],
  ])('rejects invalid options %j before reading', async (args, message) => {
    const { deps, tool } = fixture()
    await expect(tool.execute({ sessionId: 'session', ...args }, {})).rejects.toThrow(message)
    for (const read of Object.values(deps)) expect(read).not.toHaveBeenCalled()
  })

  it('distinguishes missing evidence from a failed read without leaking internal error details', async () => {
    const { deps, tool } = fixture()
    const sessionId = 'native-1'
    const view = 'step'
    const request = { sessionId, view, seq: 0 }
    deps.stepOf.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('Internal reader error'))
    await expect(tool.execute(request, {}))
      .resolves.toStrictEqual({ ok: false, error: 'evidence_not_found', sessionId, view, truncated: false })
    await expect(tool.execute(request, {}))
      .resolves.toStrictEqual({ ok: false, error: 'evidence_unavailable', sessionId, view, truncated: false })
  })

  it('checks cancellation before validating arguments or invoking a reader', async () => {
    const { deps, tool } = fixture()
    const signal = AbortSignal.abort()
    await expect(tool.execute({ sessionId: 'native-1', view: 'step', seq: 0 }, { signal }))
      .rejects.toMatchObject({ name: 'AbortError', message: 'Evidence inspection aborted' })
    expect(deps.stepOf).not.toHaveBeenCalled()
  })

  it.each(['resolved', 'rejected'])('checks cancellation after a %s read', async (outcome) => {
    const { deps, tool } = fixture()
    const controller = new AbortController()
    let finish!: () => void
    const pending = new Promise<Record<string, unknown>>((resolve, reject) => {
      finish = outcome === 'resolved' ? () => { resolve({ seq: 0 }) } : () => { reject(new Error('Reader finished after cancellation')) }
    })
    deps.stepOf.mockReturnValueOnce(pending)
    const run = tool.execute({ sessionId: 'native-1', view: 'step', seq: 0 }, { signal: controller.signal })
    expect(deps.stepOf).toHaveBeenCalledOnce()
    controller.abort()
    finish()
    await expect(run).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('removes non-JSON data and accessors, preserves duplicate references and array positions, and breaks cycles', async () => {
    const { deps, tool } = fixture()
    const readAccessor = vi.fn(() => { throw new Error('Accessor was read') })
    const risky = new Proxy({}, { ownKeys: () => { throw new Error('Cannot enumerate') } })
    const reference = { value: 1 }
    const evidence: Record<string, unknown> = {
      reference,
      again: reference,
      missing: undefined,
      value: Number.NaN,
      invalid: Infinity,
      zero: -0,
      bigint: 10n,
      map: new Map(),
      risky,
      toJSON: readAccessor,
      items: [false, , undefined, Symbol('internal'), 1],
    }
    Object.defineProperty(evidence, '__proto__', { enumerable: true, value: { safe: true } })
    Object.defineProperty(evidence, 'accessor', { enumerable: true, get: readAccessor })
    evidence.self = evidence
    deps.stepOf.mockResolvedValueOnce(evidence)

    const result = await tool.execute({ sessionId: 'native-1', view: 'step', seq: 0 }, {})
    expect(result.truncated).toBe(true)
    expect(result.data).toStrictEqual({ reference, again: reference, items: [false, null, null, null, 1], ['__proto__']: { safe: true } })
    expect(readAccessor).not.toHaveBeenCalled()
    assertBounded(result, 10_000)
  })

  it('clips deeply nested evidence and keeps later fields after an oversized key', async () => {
    const { deps, tool } = fixture()
    let nesting: Record<string, unknown> = { seq: 1 }
    for (let index = 0; index < 1000; index++) nesting = { d: nesting }
    deps.deltaOf.mockResolvedValueOnce({ nesting, ['a'.repeat(20_001)]: 'oversized key', [String.fromCodePoint(0x1f680).repeat(250)]: 3, seq: 5 })
    const result = await tool.execute({ sessionId: 'native-1', view: 'delta', seq: 5, maxChars: 1000 }, {})
    expect(result).toMatchObject({ ok: true, truncated: true, data: { nesting: { d: {} }, seq: 5 } })
    assertBounded(result, 1000)
  })

  it('handles evidence that has no serializable root', async () => {
    const { deps, tool } = fixture()
    const unreadable = new Proxy({}, { ownKeys: () => { throw new Error('Cannot enumerate') } })
    deps.stepOf.mockResolvedValueOnce(unreadable)
    const result = await tool.execute({ sessionId: 'native-1', view: 'step', seq: 0 }, {})
    expect(result).toMatchObject({ ok: true, truncated: true, data: null })
    assertBounded(result, 10_000)
  })

  it('clips text whose serialized escape sequences exceed the budget', async () => {
    const { deps, tool } = fixture()
    const text = '\n'.repeat(700)
    deps.stepOf.mockResolvedValueOnce({ text })
    const result = await tool.execute({ sessionId: 'native-1', view: 'step', seq: 0, maxChars: 1000 }, {})
    expect(result.truncated).toBe(true)
    expect((result.data as { text: string }).text).toMatch(/^\n+$/u)
    expect((result.data as { text: string }).text.length).toBeLessThan(text.length)
    assertBounded(result, 1000)
  })

  it('omits fields with insufficient room and keeps smaller siblings that fit', async () => {
    const { deps, tool } = fixture()
    const request = { sessionId: 'native-1', view: 'step', seq: 0, maxChars: 1000 }
    const envelope = { ok: true, sessionId: request.sessionId, view: request.view, truncated: false, data: { lead: '' } }
    const available = request.maxChars - Buffer.byteLength(JSON.stringify(envelope))
    const lead = 'x'.repeat(available - Buffer.byteLength(',"text":') - 1)
    deps.stepOf.mockResolvedValueOnce({ lead, text: 'a', n: 0, tail: true })
    const result = await tool.execute(request, {})
    expect(result).toMatchObject({ ok: true, truncated: true, data: { lead, n: 0 } })
    expect(result.data).toStrictEqual({ lead, n: 0 })
    assertBounded(result, request.maxChars)
  })

  it('ignores invalid pagination metadata and reads only own data fields', async () => {
    const { deps, tool } = fixture()
    const readCursor = vi.fn(() => { throw new Error('Accessor was read') })
    const page = { items: [{ seq: 0 }], total: Number.NaN }
    Object.defineProperty(page, 'nextCursor', { enumerable: true, get: readCursor })
    deps.eventsOf.mockResolvedValueOnce(page)
    await expect(tool.execute({ sessionId: 'native-1', view: 'events' }, {})).resolves.toStrictEqual({
      ok: true, sessionId: 'native-1', view: 'events', truncated: false, data: [{ seq: 0 }],
    })
    expect(readCursor).not.toHaveBeenCalled()
  })

  it.each([1000, 10_000, 20_000])('clips nested escaped and multibyte strings within %i serialized bytes', async (maxChars) => {
    const { deps, tool } = fixture()
    const content = ('\n\\"' + String.fromCodePoint(0x1f680) + '\ud800').repeat(30_000)
    deps.stepOf.mockResolvedValueOnce({ blocks: [{ kind: 'reasoning', content }] })
    const result = await tool.execute({ sessionId: 'native-1', view: 'step', seq: 0, maxChars }, {})
    const blocks = (result.data as { blocks: { kind: string; content: string }[] }).blocks
    expect(result.truncated).toBe(true)
    expect(blocks[0].kind).toBe('reasoning')
    expect(blocks[0].content.length).toBeGreaterThan(0)
    expect(content.startsWith(blocks[0].content)).toBe(true)
    assertBounded(result, maxChars)
  })

  it.each([undefined, 19])('resumes a byte-limited event page from offset %s', async (cursor) => {
    const { deps, tool } = fixture()
    const rows = Array.from({ length: 100 }, (_, ord) => ({ seq: 46, ord, detail: 'x'.repeat(200) }))
    const offset = cursor ?? 0
    deps.eventsOf.mockResolvedValueOnce({ items: rows, total: 250, nextCursor: offset + 100 })
    const result = await tool.execute({
      sessionId: 'native-1', view: 'events', limit: 100, ...(cursor === undefined ? {} : { cursor }),
    }, {})
    expect(result).toMatchObject({ ok: true, truncated: true, total: 250 })
    const data = result.data as typeof rows
    expect(result.nextCursor).toBe(offset + data.length)
    expect(data.length).toBeLessThan(rows.length)
    expect(data[0]).toStrictEqual(rows[0])
    assertBounded(result, 10_000)
    expect(rows).toHaveLength(100)
    expect(rows[99].detail).toHaveLength(200)
  })

  it('keeps a same-sequence event unconsumed when the byte budget fits only a placeholder', async () => {
    const { deps, tool } = fixture()
    const maxChars = 1000
    const sessionId = 'native-1'
    const view = 'events'
    const first = { seq: 46, ord: 0, detail: '' }
    const second = { seq: 46, ord: 1, detail: 'Completed' }
    const envelope = { ok: true, sessionId, view, truncated: false, data: [first, {}], total: 2, nextCursor: Number.MAX_SAFE_INTEGER }
    first.detail = 'x'.repeat(maxChars - Buffer.byteLength(JSON.stringify(envelope)))
    deps.eventsOf.mockResolvedValueOnce({ items: [first, second], total: 2 })
    const page = await tool.execute({ sessionId, view, maxChars }, {})
    expect(page).toMatchObject({ data: [first], nextCursor: 1, truncated: true })
    deps.eventsOf.mockResolvedValueOnce({ items: [second], total: 2 })
    await expect(tool.execute({ sessionId, view, maxChars, cursor: page.nextCursor }, {}))
      .resolves.toStrictEqual({ ok: true, sessionId, view, data: [second], truncated: false, total: 2 })
  })

  it('fails explicitly when the byte budget cannot fit an event anchor', async () => {
    const { deps, tool } = fixture()
    const maxChars = 1000
    const view = 'events'
    const envelope = { ok: true, sessionId: '', view, truncated: false, data: [{}], total: 1, nextCursor: Number.MAX_SAFE_INTEGER }
    const sessionId = 'x'.repeat(maxChars - Buffer.byteLength(JSON.stringify(envelope)))
    deps.eventsOf.mockResolvedValueOnce({ items: [{ seq: 46, ord: 0 }], total: 1 })
    await expect(tool.execute({ sessionId, view, maxChars }, {})).resolves.toStrictEqual({
      ok: false,
      error: 'max_chars_too_small',
      sessionId,
      view,
      truncated: true,
    })
  })

  it('resumes a byte-limited command page before its oldest returned command', async () => {
    const { deps, tool } = fixture()
    const rows = Array.from({ length: 12 }, (_, index) => ({ seq: 100 - index, cmd: 'x'.repeat(200) }))
    deps.commandsOf.mockResolvedValueOnce({ items: rows, total: 12 })
    const result = await tool.execute({ sessionId: 'native-1', view: 'commands', maxChars: 1000 }, {})
    const data = result.data as typeof rows
    expect(result.nextCursor).toBe(data.at(-1)?.seq)
    expect(data.length).toBeLessThan(12)
    assertBounded(result, 1000)
  })

  it('retains the page cursor if truncated rows have no sequence anchor', async () => {
    const { deps, tool } = fixture()
    const rows = Array.from({ length: 12 }, () => 'x'.repeat(200)) as unknown as Record<string, unknown>[]
    deps.commandsOf.mockResolvedValueOnce({ items: rows, total: 50, nextCursor: 9 })
    const result = await tool.execute({ sessionId: 'native-1', view: 'commands', maxChars: 1000 }, {})
    expect(result).toMatchObject({ ok: true, truncated: true, nextCursor: 9 })
    assertBounded(result, 1000)
  })

  it('rejects session IDs that would exceed the response budget even before adding evidence', async () => {
    const { deps, tool } = fixture()
    const options = { view: 'events', maxChars: 1000 }
    await expect(tool.execute({ sessionId: 'x'.repeat(1001), ...options }, {})).rejects.toThrow('sessionId is too long')
    await expect(tool.execute({ sessionId: '\n'.repeat(550), ...options }, {})).rejects.toThrow('sessionId is too long')
    expect(deps.eventsOf).not.toHaveBeenCalled()

    deps.eventsOf.mockResolvedValueOnce({ items: [], total: Number.MAX_SAFE_INTEGER, nextCursor: Number.MAX_SAFE_INTEGER })
    await expect(tool.execute({ sessionId: 'x'.repeat(900), ...options }, {})).rejects.toThrow('sessionId is too long')
  })
})
