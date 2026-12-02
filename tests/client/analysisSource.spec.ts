import { act, createElement as h } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { useAnalysisPart } from '../../src/client/analysisSource'
import { disposeRetention, RETENTION } from '../../src/client/retention'
import type { AnalysisPart } from '../../src/shared/analysis'
import { click, flush, mount, query } from './helpers/kit'

const ttl = RETENTION.analysisParts.ttlMs

function reply(id: string, part = 'cot', revision: string | null = 'revision', label = 'first'): Response {
  const data = part === 'cot' ? { cotFidelity: 'plaintext', findings: [], label } : { rows: [], findings: [], label }
  return Response.json({ ok: true, value: { sessionId: id, version: 1, revision, parts: { [part]: data } } })
}

function Probe({ id, part = 'cot', enabled = true }: { id: string; part?: AnalysisPart; enabled?: boolean }) {
  const { data, loading, error, retry } = useAnalysisPart(id, part, enabled)
  return h('button', { onClick: retry }, loading ? 'loading' : error ? 'error' : JSON.stringify(data))
}

function requestOf(init: RequestInit) {
  return JSON.parse(String(init.body)) as { sessionId: string; parts: string[] }
}

afterEach(() => {
  disposeRetention()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test('disabled cards fetch nothing and switching sessions or disabling aborts stale reads', async () => {
  const pending: { signal: AbortSignal; resolve: (value: Response) => void; reject: (error: Error) => void }[] = []
  const fetch = vi.fn((_route: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
    pending.push({ signal: init.signal as AbortSignal, resolve, reject })
  }))
  vi.stubGlobal('fetch', fetch)
  const m = await mount(h(Probe, { id: 'one', enabled: false }))
  expect(m.container.textContent).toBe('null')
  await m.update(h(Probe, { id: '' }))
  expect(fetch).not.toHaveBeenCalled()
  await m.update(h(Probe, { id: 'one' }))
  expect(m.container.textContent).toBe('loading')
  expect(fetch.mock.calls[0][0]).toBe('api/dsh-context/analysis')
  expect(fetch.mock.calls[0][1]).toMatchObject({ method: 'POST', headers: { 'content-type': 'application/json' } })
  expect(requestOf(fetch.mock.calls[0][1])).toEqual({ sessionId: 'one', parts: ['cot'] })
  await m.update(h(Probe, { id: 'two', part: 'skills' }))
  expect(pending[0].signal.aborted).toBe(true)
  await act(async () => { pending[0].resolve(reply('one')) })
  expect(m.container.textContent).toBe('loading')
  expect(requestOf(fetch.mock.calls[1][1])).toEqual({ sessionId: 'two', parts: ['skills'] })
  await m.update(h(Probe, { id: 'two', part: 'skills', enabled: false }))
  expect(pending[1].signal.aborted).toBe(true)
  await act(async () => { pending[1].reject(new Error('aborted')) })
  expect(m.container.textContent).toBe('null')
  await m.update(h(Probe, { id: 'two', part: 'skills' }))
  await m.unmount()
  expect(pending[2].signal.aborted).toBe(true)
})

test('rejects an invalid envelope, session, version, or part and retries one part', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  for (const value of [
    null, {}, { version: 2, sessionId: 'probe' }, { version: 1, sessionId: 'wrong' },
    { version: 1, sessionId: 'probe', parts: {} },
    { version: 1, sessionId: 'probe', parts: { cot: { cotFidelity: 'none' } } },
    { version: 1, sessionId: 'probe', parts: { cot: { cotFidelity: 'unknown', findings: [] } } },
  ]) {
    fetch.mockImplementationOnce(() => Promise.resolve(Response.json({ ok: value !== null, value })))
  }
  fetch.mockImplementationOnce(() => Promise.resolve(Response.json({ ok: true, value: null })))
  const m = await mount(h(Probe, { id: 'probe' }))
  for (let i = 0; i < 7; i++) {
    expect(m.container.textContent).toBe('error')
    await click(query(m.container, 'button'))
  }
  expect(m.container.textContent).toBe('null')
  expect(fetch.mock.calls.map(([, init]) => requestOf(init as RequestInit))).toEqual(
    Array.from({ length: 8 }, () => ({ sessionId: 'probe', parts: ['cot'] })),
  )
})

test('a retry bypasses the cache only while viewing the same session and part', async () => {
  const fetch = vi.fn((_route: string, init: RequestInit) => {
    const { sessionId, parts } = requestOf(init)
    return Promise.resolve(reply(sessionId, parts[0], 'revision', `${sessionId}/${parts[0]}`))
  })
  vi.stubGlobal('fetch', fetch)
  await (await mount(h(Probe, { id: 'one', part: 'skills' }))).unmount()
  await (await mount(h(Probe, { id: 'two', part: 'skills' }))).unmount()
  const m = await mount(h(Probe, { id: 'one' }))
  await click(query(m.container, 'button'))
  expect(fetch).toHaveBeenCalledTimes(4)

  await m.update(h(Probe, { id: 'one', part: 'skills' }))
  expect(m.container.textContent).toContain('one/skills')
  expect(fetch).toHaveBeenCalledTimes(4)
  await click(query(m.container, 'button'))
  expect(fetch).toHaveBeenCalledTimes(5)

  await m.update(h(Probe, { id: 'two', part: 'skills' }))
  expect(m.container.textContent).toContain('two/skills')
  expect(fetch).toHaveBeenCalledTimes(5)
  await m.update(h(Probe, { id: 'one', part: 'skills' }))
  expect(m.container.textContent).toContain('one/skills')
  expect(fetch).toHaveBeenCalledTimes(5)
})

test('reuses durable parts, refreshes visible live data, and retires the cache and active reads on disposal', async () => {
  vi.useFakeTimers()
  let revision: string | null = 'r1'
  let label = 'old'
  const fetch = vi.fn((_route: string, init: RequestInit) => {
    const { sessionId, parts } = requestOf(init)
    return Promise.resolve(reply(sessionId, parts[0], revision, label))
  })
  vi.stubGlobal('fetch', fetch)
  const open = (part: AnalysisPart) => mount(h(Probe, { id: 'shared', part }))
  await (await open('cot')).unmount()
  await (await open('skills')).unmount()
  const m = await open('cot')
  expect(m.container.textContent).toContain('old')
  expect(fetch).toHaveBeenCalledTimes(2)
  revision = 'r2'
  label = 'revised'
  await act(async () => { await vi.advanceTimersByTimeAsync(ttl) })
  expect(m.container.textContent).toContain('revised')
  revision = null
  label = 'live'
  await act(async () => { await vi.advanceTimersByTimeAsync(ttl) })
  expect(m.container.textContent).toContain('live')
  await m.unmount()
  const fresh = await open('cot')
  expect(fetch).toHaveBeenCalledTimes(5)
  const signal = fetch.mock.calls.at(-1)?.[1].signal
  disposeRetention()
  expect(signal?.aborted).toBe(true)
  await act(async () => { await vi.advanceTimersByTimeAsync(ttl * 2) })
  expect(fetch).toHaveBeenCalledTimes(5)
  await fresh.unmount()
  revision = ''
  await (await open('cot')).unmount()
  await (await open('cot')).unmount()
  expect(fetch).toHaveBeenCalledTimes(7)
})

test('expires individual parts and evicts the least recently used session past eight', async () => {
  vi.useFakeTimers()
  const fetch = vi.fn((_route: string, init: RequestInit) => {
    const { sessionId, parts } = requestOf(init)
    return Promise.resolve(reply(sessionId, parts[0]))
  })
  vi.stubGlobal('fetch', fetch)
  const open = async (id: string, part: AnalysisPart = 'cot') => (await mount(h(Probe, { id, part }))).unmount()
  for (let i = 0; i < 8; i++) await open(String(i))
  await open('0')
  await open('8')
  await open('0')
  expect(fetch).toHaveBeenCalledTimes(9)
  await open('1')
  expect(fetch).toHaveBeenCalledTimes(10)
  await vi.advanceTimersByTimeAsync(ttl / 2)
  await open('1', 'skills')
  await vi.advanceTimersByTimeAsync(ttl / 2)
  await open('1', 'skills')
  expect(fetch).toHaveBeenCalledTimes(11)
  await open('1')
  expect(fetch).toHaveBeenCalledTimes(12)
  await vi.advanceTimersByTimeAsync(ttl)
  await open('1')
  expect(fetch).toHaveBeenCalledTimes(13)
  disposeRetention()
  await flush()
  await open('1')
  expect(fetch).toHaveBeenCalledTimes(14)
})
