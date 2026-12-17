import { act, createElement as h } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { ANALYSIS_LIVE_REFRESH_MS, useAnalysisBundle, useAnalysisPart, useSemanticAi } from '../../src/client/analysisSource'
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

test('reuses durable parts without background polling, revalidates on visibility return after ttl, refreshes visible live data, and retires reads on disposal', async () => {
  vi.useFakeTimers()
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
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
  await act(async () => { await vi.advanceTimersByTimeAsync(ttl / 2) })
  expect(fetch).toHaveBeenCalledTimes(2)
  visibility.mockReturnValue('hidden')
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  visibility.mockReturnValue('visible')
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(fetch).toHaveBeenCalledTimes(2)

  await act(async () => { await vi.advanceTimersByTimeAsync(ttl) })
  expect(fetch).toHaveBeenCalledTimes(2)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(m.container.textContent).toContain('revised')
  expect(fetch).toHaveBeenCalledTimes(3)

  revision = null
  label = 'live-1'
  await act(async () => { await vi.advanceTimersByTimeAsync(ttl) })
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(m.container.textContent).toContain('live-1')
  expect(fetch).toHaveBeenCalledTimes(4)

  label = 'live-2'
  await act(async () => { await vi.advanceTimersByTimeAsync(ANALYSIS_LIVE_REFRESH_MS) })
  expect(m.container.textContent).toContain('live-2')
  expect(fetch).toHaveBeenCalledTimes(5)

  label = 'live-3'
  visibility.mockReturnValue('hidden')
  await act(async () => { await vi.advanceTimersByTimeAsync(ANALYSIS_LIVE_REFRESH_MS) })
  expect(fetch).toHaveBeenCalledTimes(5)
  visibility.mockReturnValue('visible')
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(m.container.textContent).toContain('live-3')
  expect(fetch).toHaveBeenCalledTimes(6)

  await m.unmount()
  const fresh = await open('cot')
  expect(fetch).toHaveBeenCalledTimes(7)
  const signal = fetch.mock.calls.at(-1)?.[1].signal
  disposeRetention()
  expect(signal?.aborted).toBe(true)
  await act(async () => { await vi.advanceTimersByTimeAsync(ANALYSIS_LIVE_REFRESH_MS * 2) })
  expect(fetch).toHaveBeenCalledTimes(7)
  await fresh.unmount()
  revision = ''
  await (await open('cot')).unmount()
  await (await open('cot')).unmount()
  expect(fetch).toHaveBeenCalledTimes(9)
  visibility.mockRestore()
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

test('useAnalysisBundle fetches all parts in one call, caches durable bundles, retries, and handles errors', async () => {
  vi.useFakeTimers()
  const fullParts = {
    cot: { cotFidelity: 'plaintext', findings: [] },
    semantics: { interactions: [], steps: [] },
    skills: { rows: [], findings: [] },
    taskFlow: { tasks: [], phases: [], transitions: [], findings: [] },
    delegation: { branches: [], reviewLoops: [], findings: [] },
  }
  const fetch = vi.fn((_route: string, init: RequestInit) => {
    const { sessionId } = requestOf(init)
    return Promise.resolve(Response.json({ ok: true, value: { version: 1, sessionId, revision: 'rev1', parts: fullParts } }))
  })
  vi.stubGlobal('fetch', fetch)

  function BundleProbe({ id, enabled = true }: { id: string; enabled?: boolean }) {
    const { parts, loading, error, retry } = useAnalysisBundle(id, enabled)
    return h('button', { onClick: retry }, loading ? 'loading' : error ? 'error' : parts === null ? 'null' : 'ready')
  }

  const m = await mount(h(BundleProbe, { id: 'b1', enabled: false }))
  expect(m.container.textContent).toBe('null')
  expect(fetch).not.toHaveBeenCalled()
  await m.update(h(BundleProbe, { id: 'b1', enabled: true }))
  expect(m.container.textContent).toBe('ready')
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(requestOf(fetch.mock.calls[0][1]).parts).toEqual(['cot', 'semantics', 'skills', 'taskFlow', 'delegation'])

  await m.unmount()
  const m2 = await mount(h(BundleProbe, { id: 'b1', enabled: true }))
  expect(m2.container.textContent).toBe('ready')
  expect(fetch).toHaveBeenCalledTimes(1)

  fetch.mockResolvedValueOnce(Response.json({ ok: true, value: { version: 1, sessionId: 'b2', parts: {} } }))
  await m2.update(h(BundleProbe, { id: 'b2', enabled: true }))
  expect(m2.container.textContent).toBe('error')
  await click(query(m2.container, 'button'))
  expect(m2.container.textContent).toBe('ready')

  fetch.mockResolvedValueOnce(Response.json({ ok: true, value: { version: 1, sessionId: 'b3b', revision: 'rev-partial', parts: { cot: fullParts.cot } } }))
  await m2.update(h(BundleProbe, { id: 'b3b', enabled: true }))
  expect(m2.container.textContent).toBe('ready')
  const callsAfterPartial = fetch.mock.calls.length
  await m2.update(h(BundleProbe, { id: 'b3b', enabled: false }))
  await m2.update(h(BundleProbe, { id: 'b3b', enabled: true }))
  expect(fetch).toHaveBeenCalledTimes(callsAfterPartial + 1)

  fetch.mockResolvedValueOnce(Response.json({ ok: true, value: null }))
  await m2.update(h(BundleProbe, { id: 'b3', enabled: true }))
  expect(m2.container.textContent).toBe('null')

  for (const invalid of [
    { version: 2, sessionId: 'b4', parts: fullParts },
    { version: 1, sessionId: 'b4', parts: null },
    { version: 1, sessionId: 'b4', parts: { cot: { cotFidelity: 'bad', findings: [] } } },
  ]) {
    fetch.mockResolvedValueOnce(Response.json({ ok: true, value: invalid }))
    await m2.update(h(BundleProbe, { id: 'b4', enabled: true }))
    expect(m2.container.textContent).toBe('error')
    await m2.update(h(BundleProbe, { id: 'b4', enabled: false }))
  }

  fetch.mockResolvedValueOnce(Response.json({
    ok: true,
    value: { version: 1, sessionId: 'b4-partial', parts: { cot: { cotFidelity: 'bad', findings: [] }, skills: fullParts.skills } },
  }))
  await m2.update(h(BundleProbe, { id: 'b4-partial', enabled: true }))
  expect(m2.container.textContent).toBe('ready')

  let resPending!: (r: Response) => void
  let rejPending!: (e: Error) => void
  fetch.mockImplementationOnce(() => new Promise<Response>((r) => { resPending = r }))
  await m2.update(h(BundleProbe, { id: 'b5', enabled: true }))
  await m2.update(h(BundleProbe, { id: 'b5', enabled: false }))
  await act(async () => { resPending(Response.json({ ok: true, value: { version: 1, sessionId: 'b5', parts: fullParts } })) })

  fetch.mockImplementationOnce(() => new Promise<Response>((_r, rej) => { rejPending = rej }))
  await m2.update(h(BundleProbe, { id: 'b6', enabled: true }))
  await m2.update(h(BundleProbe, { id: 'b6', enabled: false }))
  await act(async () => { rejPending(new Error('aborted')) })
  await m2.unmount()
})

test('useSemanticAi never auto-fetches, submits on demand, handles errors, and resets on session change', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)

  function AiProbe({ id }: { id: string }) {
    const ai = useSemanticAi(id)
    return h('div', null,
      h('button', { 'data-run': '1', onClick: () => { ai.run('split') } }, 'run'),
      h('button', { 'data-force': '1', onClick: () => { ai.run('split', true) } }, 'force'),
      h('button', { 'data-empty': '1', onClick: () => { ai.run('   ') } }, 'empty'),
      h('button', { 'data-clear': '1', onClick: ai.clear }, 'clear'),
      h('span', null, ai.loading ? 'loading' : ai.error ? 'error' : ai.data?.status ?? 'idle'),
    )
  }

  const m = await mount(h(AiProbe, { id: 's1' }))
  expect(fetch).not.toHaveBeenCalled()
  expect(query(m.container, 'span').textContent).toBe('idle')
  await click(query(m.container, '[data-empty]'))
  expect(fetch).not.toHaveBeenCalled()

  fetch.mockResolvedValueOnce(Response.json({
    ok: true,
    value: { status: 'ok', sessionId: 's1', prompt: 'split', cached: false, digestBytes: 100, categories: [], interactions: [], steps: [] },
  }))
  await click(query(m.container, '[data-run]'))
  expect(query(m.container, 'span').textContent).toBe('ok')
  expect(fetch.mock.calls[0][0]).toBe('api/dsh-context/analysis/semantic')

  fetch.mockRejectedValueOnce(new Error('net'))
  await click(query(m.container, '[data-force]'))
  expect(query(m.container, 'span').textContent).toBe('error')

  await click(query(m.container, '[data-clear]'))
  expect(query(m.container, 'span').textContent).toBe('idle')

  fetch.mockResolvedValueOnce(Response.json({ ok: true, value: { status: 'bad-status', sessionId: 's2' } }))
  await m.update(h(AiProbe, { id: 's2' }))
  await click(query(m.container, '[data-run]'))
  expect(query(m.container, 'span').textContent).toBe('error')

  fetch.mockResolvedValueOnce(Response.json({ ok: true, value: null }))
  await click(query(m.container, '[data-run]'))
  expect(query(m.container, 'span').textContent).toBe('error')

  for (const invalid of [
    { status: 'ok', sessionId: 'wrong', categories: [], interactions: [], steps: [] },
    { status: 'ok', sessionId: 's2', categories: 'bad', interactions: [], steps: [] },
  ]) {
    fetch.mockResolvedValueOnce(Response.json({ ok: true, value: invalid }))
    await click(query(m.container, '[data-run]'))
    expect(query(m.container, 'span').textContent).toBe('error')
  }

  let resAi!: (r: Response) => void
  let rejAi!: (e: Error) => void
  fetch.mockImplementationOnce(() => new Promise<Response>((r) => { resAi = r }))
  await click(query(m.container, '[data-run]'))
  await click(query(m.container, '[data-clear]'))
  await act(async () => {
    resAi(Response.json({
      ok: true,
      value: { status: 'ok', sessionId: 's2', prompt: 'split', cached: false, digestBytes: 1, categories: [], interactions: [], steps: [] },
    }))
  })

  fetch.mockImplementationOnce(() => new Promise<Response>((_r, rej) => { rejAi = rej }))
  await click(query(m.container, '[data-run]'))
  await m.unmount()
  await act(async () => { rejAi(new Error('aborted')) })
})
