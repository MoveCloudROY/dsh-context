import { Buffer } from 'node:buffer'
import { describe, expect, test, vi } from 'vitest'
import { createListSessionsTool, LIST_SESSIONS_TOOL_NAME, type ListSessionsDeps, type SessionListCandidate } from '../../src/host/agent/listSessionsTool'

function row(sessionId: string, fields: Partial<SessionListCandidate> = {}): SessionListCandidate {
  return { sessionId, source: 'dsh', updatedAt: 10, steps: 1, turns: 1, totalTokens: 100, ...fields }
}

function setup(rows: readonly SessionListCandidate[] | null = []) {
  const queryRows = vi.fn<ListSessionsDeps['queryRows']>().mockResolvedValue(rows)
  return { queryRows, tool: createListSessionsTool({ queryRows }) }
}

describe('context_list_sessions', () => {
  test('declares the tool contract and renders the canonical result as JSON text', async () => {
    const session = row('one')
    const { tool, queryRows } = setup([session])
    const result = await tool.execute(undefined, {})

    expect(tool.name).toBe(LIST_SESSIONS_TOOL_NAME)
    expect(tool.name).toBe('context_list_sessions')
    expect(tool.timeoutMs).toBe(15_000)
    expect(tool.isConcurrencySafe()).toBe(true)
    expect(tool.parameters).toMatchObject({ type: 'object', additionalProperties: false, properties: {
      range: { default: '30d' },
      source: { default: 'all' },
      coverage: { default: 'all' },
      sort: { default: 'updated' },
      limit: { type: 'integer', default: 15 },
      excludeSelf: { default: true },
    } })
    expect(queryRows).toHaveBeenCalledExactlyOnceWith({ range: '30d', source: 'all', coverage: 'all' })
    expect(result).toStrictEqual({ ok: true, totalMatched: 1, returned: 1, truncated: false, sessions: [session] })
    expect(tool.output.render({}, result)).toStrictEqual([{ type: 'text', text: JSON.stringify(result) }])
  })

  test('forwards corpus scope and the original signal, mapping native to dsh', async () => {
    const { tool, queryRows } = setup()
    const { signal } = new AbortController()
    const result = await tool.execute({ range: '7d', source: 'native', coverage: 'archived' }, { signal })
    await tool.execute({ range: 'all', source: 'paseo', coverage: 'active' }, {})

    expect(queryRows.mock.calls).toStrictEqual([
      [{ range: '7d', source: 'dsh', coverage: 'archived', signal }],
      [{ range: 'all', source: 'paseo', coverage: 'active' }],
    ])
    expect(result).toStrictEqual({ ok: true, totalMatched: 0, returned: 0, truncated: false, sessions: [] })
  })

  test('returns the unavailable envelope when the corpus cannot be read', async () => {
    const { tool } = setup(null)
    expect(await tool.execute({}, {})).toStrictEqual({
      ok: false, error: 'overview_unavailable', totalMatched: 0, returned: 0, truncated: false, sessions: [],
    })
  })

  test('matches all four query fields, intersects the cwd scope, and can include the calling session', async () => {
    const rows = [
      row('self', { cwd: '/Work/Proj', title: 'MATCH' }),
      row('MATCH-id', { cwd: '/Work/Proj' }),
      row('title', { cwd: '/work/PROJ', title: 'A Match' }),
      row('cwd', { cwd: '/work/proj/match' }),
      row('host', { cwd: '/work/proj', hostLabel: 'Remote Match', source: 'codex' }),
      row('unrelated', { cwd: '/work/proj' }),
      row('missing-cwd', { title: 'Match' }),
      row('other-cwd', { cwd: '/other', title: 'Match' }),
    ]
    const { tool } = setup(rows)
    const args = { cwd: ' WoRk/PrOj ', query: ' MaTcH ' }
    const exec = { agent: { id: 'self' } }
    const filtered = await tool.execute(args, exec)
    const included = await tool.execute({ ...args, excludeSelf: false }, exec)

    expect(filtered.sessions.map(session => session.sessionId)).toEqual(['MATCH-id', 'cwd', 'host', 'title'])
    expect(filtered.totalMatched).toBe(4)
    expect(included.sessions.map(session => session.sessionId)).toContain('self')
    expect(included.totalMatched).toBe(5)
  })

  const ranked = Object.freeze([
    Object.freeze(row('z', { updatedAt: 6, totalTokens: 1, steps: 1 })),
    Object.freeze(row('b', { updatedAt: 5, totalTokens: 8, steps: 4, costUsd: 1, activeMs: 0 })),
    Object.freeze(row('a', { updatedAt: 5, totalTokens: 8, steps: 2, costUsd: 0, activeMs: 4 })),
    Object.freeze(row('x', { updatedAt: 3, totalTokens: 12, steps: 8, costUsd: 2, activeMs: 9 })),
    Object.freeze(row('y', { updatedAt: 4, totalTokens: 8, steps: 4 })),
  ])

  test.each([
    ['updated', ['z', 'a', 'b', 'y', 'x']],
    ['tokens', ['x', 'a', 'b', 'y', 'z']],
    ['cost', ['x', 'b', 'a', 'z', 'y']],
    ['steps', ['x', 'b', 'y', 'a', 'z']],
    ['duration', ['x', 'a', 'b', 'z', 'y']],
  ])('sorts by %s with recency and ID as tie-breakers', async (sort, ids) => {
    const { tool } = setup(ranked)
    const result = await tool.execute({ sort }, {})
    expect(result.sessions.map(session => session.sessionId)).toEqual(ids)
    expect(result).toMatchObject({ totalMatched: 5, returned: 5, truncated: false })
  })

  test('counts all matches while retaining only the requested highest-ranked rows', async () => {
    const rows = Array.from({ length: 60 }, (_, index) => row(`session-${index}`, { updatedAt: index }))
    const { tool } = setup(rows)
    const defaults = await tool.execute({}, {})
    const max = await tool.execute({ limit: 50 }, {})
    const one = await tool.execute({ limit: 1 }, {})
    const { tool: mixed } = setup(ranked)
    const tokens = await mixed.execute({ limit: 1, sort: 'tokens' }, {})

    expect(defaults).toMatchObject({ totalMatched: 60, returned: 15, truncated: true })
    expect(defaults.sessions.map(session => session.updatedAt)).toEqual(Array.from({ length: 15 }, (_, index) => 59 - index))
    expect(max).toMatchObject({ totalMatched: 60, returned: 50, truncated: true })
    expect(max.sessions.at(-1)?.updatedAt).toBe(10)
    expect(one).toMatchObject({ totalMatched: 60, returned: 1, truncated: true })
    expect(one.sessions.map(session => session.sessionId)).toEqual(['session-59'])
    expect(tokens.sessions.map(session => session.sessionId)).toEqual(['x'])
  })

  test('returns only declared JSON-safe metrics and calculates bounded occupancy', async () => {
    const metadata = {
      title: 'Build logs', source: 'antigravity', hostId: 'host-1', hostLabel: 'Remote', cwd: '/work/project',
      currentTokens: 2, contextWindow: 3, costUsd: 0, activeMs: 0, hasFleet: false, archived: true,
    } satisfies Partial<SessionListCandidate>
    const withMetadata = { ...row('round', metadata), privateField: 'internal' }
    const rows = [
      withMetadata,
      row('over', { currentTokens: 12, contextWindow: 10, archived: false, hasFleet: true }),
      row('under', { currentTokens: -1, contextWindow: 10 }),
      row('empty-window', { currentTokens: 5, contextWindow: 0 }),
      row('no-window', { currentTokens: 5 }),
      row('no-sample', { contextWindow: 10 }),
      row('missing', { title: undefined, hasFleet: undefined, costUsd: NaN, activeMs: Infinity, totalTokens: -0 }),
      row('zero', { currentTokens: -0, contextWindow: 10 }),
    ]
    const { tool } = setup(rows)
    const result = await tool.execute({}, {})

    expect(Object.fromEntries(result.sessions.map(session => [session.sessionId, session]))).toStrictEqual({
      round: { ...row('round', metadata), peakOccupancy: 66.7 },
      over: { ...rows[1], peakOccupancy: 100 },
      under: { ...rows[2], peakOccupancy: 0 },
      'empty-window': rows[3],
      'no-window': rows[4],
      'no-sample': rows[5],
      missing: row('missing', { totalTokens: 0 }),
      zero: { ...row('zero', { currentTokens: 0, contextWindow: 10 }), peakOccupancy: 0 },
    })
    expect(result).toStrictEqual(JSON.parse(JSON.stringify(result)))
  })

  test('reports an invalid required corpus metric', async () => {
    const { tool } = setup([row('metrics', { steps: NaN })])
    await expect(tool.execute({}, {})).rejects.toThrow(/steps.*finite/)
  })

  test('counts UTF-8 bytes and drops the ranked suffix when the next row would overflow', async () => {
    const title = '\u{1f680}"\\'.repeat(1200)
    const rows = [row('first', { title, updatedAt: 3 }), row('second', { title, updatedAt: 2 }), row('third', { updatedAt: 1 })]
    const { tool } = setup(rows)
    const result = await tool.execute({}, {})

    expect(result).toStrictEqual({ ok: true, totalMatched: 3, returned: 1, truncated: true, sessions: [rows[0]] })
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(12_288)
  })

  test('keeps a result that lands exactly on the byte cap', async () => {
    const session = row('at-limit', { title: '' })
    const { tool } = setup([session])
    const baseline = await tool.execute({}, {})
    session.title = 'x'.repeat(12_288 - Buffer.byteLength(JSON.stringify(baseline)))
    const result = await tool.execute({}, {})

    expect(Buffer.byteLength(JSON.stringify(result))).toBe(12_288)
    expect(result).toStrictEqual({ ...baseline, sessions: [session] })
    session.title += 'x'
    expect(await tool.execute({}, {})).toStrictEqual({ ok: true, totalMatched: 1, returned: 0, truncated: true, sessions: [] })
  })

  test.each([
    row('x'.repeat(20_000)),
    row('large-title', { title: 'x'.repeat(20_000) }),
  ])('omits a leading row when a single field exceeds the cap', async oversized => {
    const { tool } = setup([row('later', { updatedAt: 1 }), oversized])
    expect(await tool.execute({}, {})).toStrictEqual({ ok: true, totalMatched: 2, returned: 0, truncated: true, sessions: [] })
  })

  test.each([
    [null, /arguments must be an object/],
    [[], /arguments must be an object/],
    [new Date(0), /arguments must be an object/],
    [JSON.parse('{"__proto__":{}}') as unknown, /Unknown list sessions argument "__proto__"/],
    [{ [Symbol('unexpected')]: true }, /string keys/],
    [{ range: '90d' }, /"range" must be one of/],
    [{ source: 1 }, /"source" must be one of/],
    [{ coverage: null }, /"coverage" must be one of/],
    [{ sort: 'unknown' }, /"sort" must be one of/],
    [{ cwd: false }, /"cwd" must be a string/],
    [{ query: ['alpha'] }, /"query" must be a string/],
    [{ limit: '1' }, /"limit" must be an integer from 1 to 50/],
    [{ limit: 1.5 }, /"limit" must be an integer from 1 to 50/],
    [{ limit: 0 }, /"limit" must be an integer from 1 to 50/],
    [{ limit: 51 }, /"limit" must be an integer from 1 to 50/],
    [{ excludeSelf: 'false' }, /"excludeSelf" must be a boolean/],
  ])('rejects malformed arguments with a clear error', async (args, error) => {
    const { tool, queryRows } = setup()
    await expect(tool.execute(args, {})).rejects.toThrow(error)
    expect(queryRows).not.toHaveBeenCalled()
  })

  test('handles unreadable argument objects and accepts null-prototype records', async () => {
    const { tool, queryRows } = setup()
    const unreadable = { get cwd() { throw new TypeError('unreadable') } }
    await expect(tool.execute(unreadable, {})).rejects.toThrow(new Error('Could not read list sessions arguments.'))
    expect(queryRows).not.toHaveBeenCalled()
    const args = Object.assign(Object.create(null) as Record<string, unknown>, { range: 'today' })
    await tool.execute(args, {})
    expect(queryRows).toHaveBeenCalledExactlyOnceWith({ range: 'today', source: 'all', coverage: 'all' })
  })

  test('aborts before touching the corpus', async () => {
    const { tool, queryRows } = setup()
    await expect(tool.execute({}, { signal: AbortSignal.abort() })).rejects.toThrow(/aborted/)
    expect(queryRows).not.toHaveBeenCalled()
  })

  test.each(['resolve', 'reject'])('aborts when cancellation arrives while the corpus read is pending and it will %s', async outcome => {
    const { tool, queryRows } = setup([row('one')])
    if (outcome === 'reject') queryRows.mockRejectedValueOnce(new Error('read failed'))
    const controller = new AbortController()
    const pending = tool.execute({}, { signal: controller.signal })
    expect(queryRows).toHaveBeenCalledOnce()
    controller.abort()
    await expect(pending).rejects.toThrow(/aborted/)
  })

  test('preserves a corpus failure when the caller has not cancelled', async () => {
    const { tool, queryRows } = setup()
    const error = new Error('read failed')
    queryRows.mockRejectedValueOnce(error)
    await expect(tool.execute({}, {})).rejects.toBe(error)
  })
})
