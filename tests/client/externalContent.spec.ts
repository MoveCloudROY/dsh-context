import { createElement as h } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { contentFetcherOf, makeExternalContentFetcher, useContextContent } from '../../src/client/externalContent'
import { asClientCtx, TestClientCtx } from './helpers/harness'
import { click, mount, query, text, until } from './helpers/kit'
import { Browser, catRow, kit, props, tl } from './components/browserHarness'

const SESSION = 'ext:codex:thread-1'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function reply(value: unknown): Response {
  return Response.json({ ok: true, value })
}

test.each(['claude', 'codex'] as const)('loads the %s system prompt on expansion and keeps tool metadata on a content miss', async (source) => {
  const session = `ext:${source}:fixture`
  const truncated = source === 'codex'
  const first = 'Prompt instructions. '.repeat(900)
  const fetch = vi.fn()
    .mockResolvedValueOnce(reply({ truncated, blocks: [
      { kind: 'text', text: first },
      { kind: 'reasoning', text: 'Excluded from the prompt' },
      { kind: 'text', text: 'Final instruction.' },
    ] }))
    .mockResolvedValueOnce(reply(source === 'claude' ? null : { truncated: false, blocks: [{ kind: 'reasoning', text: 'No schema here' }] }))
  vi.stubGlobal('fetch', fetch)
  const ctx = new TestClientCtx()
  const data = tl({
    current: { system: 100, tools: 10, user: 0, inject: 0, skill: 0, assistant: 0, tool: 0, total: 110 },
    systems: [{ seq: 3, time: 3, tokens: 100 }],
  })
  const headers = { headers: [{ seq: 4, time: 4, tools: [{ name: 'lookup', tokens: 10 }] }] }
  function Inspector() {
    return h(Browser, props({ session, data, headers, ...useContextContent(asClientCtx(ctx), session) }))
  }
  const m = await mount(h(Inspector))
  try {
    expect(fetch).not.toHaveBeenCalled()
    await click(catRow(m, 'system'))
    await until(() => text(m.container).includes('Final instruction.'), 'The system prompt did not render')
    const prompt = query(m.container, '.lc-br-content')
    expect(text(prompt)).toContain(first.trim())
    expect(text(prompt)).not.toContain('Excluded from the prompt')
    expect(text(prompt).includes(kit.t('external.truncated'))).toBe(truncated)
    await click(catRow(m, 'tools'))
    await until(() => text(m.container).includes(kit.t('browser.headerMetaOnly')), 'The tool metadata fallback did not render')
    expect(text(query(m.container, '.lc-br-body'))).toContain('lookup')
    expect(fetch.mock.calls.map(([, options]) => JSON.parse(options.body))).toEqual([
      { sessionId: session, seq: 3, maxChars: 65_536 },
      { sessionId: session, seq: 4, maxChars: 65_536 },
    ])
  } finally {
    await m.unmount()
    ctx.dispose()
  }
})

test('posts relative targeted reads and maps each supported content block', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(reply({
    truncated: true,
    blocks: [
      { kind: 'text', text: 'output' },
      { kind: 'reasoning', text: 'summary' },
      { kind: 'tool-call', text: '{"name":"Read","args":{"path":"src"}}' },
      { kind: 'tool-call', text: '{"name":"clipped"' },
      { kind: 'tool-call', text: '{"name":"incomplete"}' },
      { kind: 'tool-call', text: 'null' },
      { kind: 'tool-result', text: 'result' },
      { kind: 'future-kind', text: 'retained' },
      { kind: 'text', text: 42 },
      { text: 'no kind' },
      null,
    ],
  }))
  vi.stubGlobal('fetch', fetch)
  const node = await makeExternalContentFetcher(SESSION)(23, 'n23')
  expect(fetch).toHaveBeenCalledWith('api/dsh-context/content', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: SESSION, seq: 23, nodeId: 'n23' }),
  })
  expect(node).toEqual({
    kind: 'external',
    seq: 23,
    truncated: true,
    content: [
      { kind: 'text', text: 'output' },
      { kind: 'reasoning', text: 'summary' },
      { kind: 'tool-call', name: 'Read', argsRaw: '{"path":"src"}' },
      { kind: 'tool-call', argsRaw: '{"name":"clipped"' },
      { kind: 'tool-call', argsRaw: '{"name":"incomplete"}' },
      { kind: 'tool-call', argsRaw: 'null' },
      { kind: 'tool-result', content: [{ kind: 'text', text: 'result' }] },
      { kind: 'future-kind', text: 'retained' },
    ],
  })
})

test('distinguishes missing, empty, malformed, and failed reads without a native history face', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(reply(null))
    .mockResolvedValueOnce(reply({ blocks: [], truncated: false }))
    .mockResolvedValueOnce(reply([]))
    .mockResolvedValueOnce(reply({ blocks: [], truncated: 'yes' }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
  vi.stubGlobal('fetch', fetch)
  const ctx = new TestClientCtx()
  expect(contentFetcherOf(asClientCtx(ctx), undefined)).toBeUndefined()
  expect(contentFetcherOf(asClientCtx(ctx), 'native')).toBeUndefined()
  const read = contentFetcherOf(asClientCtx(ctx), SESSION)!
  await expect(read(1)).resolves.toBeNull()
  await expect(read(1)).resolves.toStrictEqual({ kind: 'external', seq: 1, content: [] })
  await expect(read(2)).rejects.toThrow('read malformed')
  await expect(read(2)).rejects.toThrow('read malformed')
  await expect(read(2)).rejects.toMatchObject({ status: 503 })
  expect(fetch.mock.calls[0][1].body).toBe(JSON.stringify({ sessionId: SESSION, seq: 1 }))
  ctx.dispose()
})

test('deduplicates concurrent and completed reads, keys explicit selectors separately, and evicts the least recent read', async () => {
  const fetch = vi.fn(async () => reply({ blocks: [], truncated: false }))
  vi.stubGlobal('fetch', fetch)
  const read = makeExternalContentFetcher(SESSION)
  const first = read(0)
  expect(read(0)).toBe(first)
  await first
  expect(read(0)).toBe(first)
  const selected = read(0, 'n0')
  expect(selected).not.toBe(first)
  await selected
  expect(read(0, 'n0')).toBe(selected)
  expect(fetch).toHaveBeenCalledTimes(2)
  for (let seq = 1; seq <= 62; seq++) await read(seq)
  expect(read(0)).toBe(first)
  await read(63)
  expect(read(0)).toBe(first)
  const reread = read(0, 'n0')
  expect(reread).not.toBe(selected)
  await reread
  expect(fetch).toHaveBeenCalledTimes(66)
})

test('refreshes expired reads without letting an older miss discard their replacements', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
  let complete!: (response: Response) => void
  const initialResponse = new Promise<Response>(resolve => { complete = resolve })
  const fetch = vi.fn()
    .mockReturnValueOnce(initialResponse)
    .mockImplementation(async () => reply({ blocks: [{ kind: 'text', text: 'fresh' }], truncated: false }))
  vi.stubGlobal('fetch', fetch)
  const read = makeExternalContentFetcher(SESSION)
  const initial = read(1)
  now.mockReturnValue(61_000)
  const current = read(1)
  await expect(current).resolves.toMatchObject({ content: [{ kind: 'text', text: 'fresh' }] })
  complete(reply(null))
  await expect(initial).resolves.toBeNull()
  expect(read(1)).toBe(current)
  expect(fetch).toHaveBeenCalledTimes(2)
})
