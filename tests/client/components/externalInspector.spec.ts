import { act, createElement as h } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { ExternalInspector, type FleetViewProps } from '../../../src/client/components/externalInspector'
import { makeOverviewCard } from '../../../src/client/components/overviewCard'
import { DICTS } from '../../../src/client/i18n'
import { invalidate, resetInvalidations } from '../../../src/client/invalidation'
import { readExternalCapabilities } from '../../../src/client/externalSources'
import { takeContextFocusRequest } from '../../../src/client/viewFocus'
import type { ContextViewProps } from '../../../src/client/services'
import {
  overviewBodies, panelPageValue, panelRows, panelSummaryRaw, scopeOf, stubPanelRoutes,
} from '../overview.fixtures'
import { click, flush, makeKit, mount, query, queryAll, text, typeText, until } from '../helpers/kit'
import { settingsWith } from './contextViewHarness'
import { makeCtx, openPanel } from './overviewPanelHarness'

const full = { id: 'ext:codex:thread', title: 'Imported thread', cwd: '/work/tree', updatedAt: 1, source: 'codex' as const,
  orchestrator: 'paseo' as const, fidelity: 'full' as const, cotFidelity: 'summary' as const }
const stub = { id: 'ext:paseo:worker', updatedAt: 2, fidelity: 'metadata-only' as const, orchestrator: 'paseo' as const }

afterEach(() => {
  vi.unstubAllGlobals()
  resetInvalidations()
  vi.useRealTimers()
})

test('renders metadata, switches views locally, and handles back without opening a native session', async () => {
  const onBack = vi.fn()
  const onOpenExternal = vi.fn()
  const props = {
    ContextView: (p: ContextViewProps) => h('div', null,
      h('button', { onClick: p.onOpenFleet }, 'Context ' + p.sessionId),
      h('button', { 'data-return': '1', onClick: p.onReturnAnalysis }, 'Back to analysis'),
    ),
    FleetView: ({ onOpenExternal: onOpen }: FleetViewProps) =>
      h('button', { onClick: () => { onOpen?.(stub) } }, 'Fleet body'),
    t: makeKit().t,
    onBack,
    onOpenExternal,
  }
  const view = await mount(h(ExternalInspector, { ...props, row: full }))
  expect(text(query(view.container, 'h1'))).toBe(full.title)
  expect(text(query(view.container, '.lc-ext-path'))).toBe(full.cwd)
  expect(queryAll(view.container, '.lc-ext-badge').map(text)).toEqual(['Codex', 'Paseo', 'Summary CoT'])
  await click(query(view.container, '.lc-ext-scroll button'))
  expect(text(query(view.container, '.lc-ext-tabs button[aria-pressed=true]'))).toBe('Fleet')
  await click(query(view.container, '.lc-ext-scroll button'))
  expect(onOpenExternal).toHaveBeenCalledWith(stub)
  await click(query(view.container, '.lc-ext-tabs button'))
  expect(text(query(view.container, '.lc-ext-scroll'))).toContain('Context ' + full.id)
  const fetch = vi.fn((_route: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { sessionId: string; parts: string[] }
    const out: Record<string, unknown> = {}
    if (body.parts.includes('cot')) out.cot = { cotFidelity: 'summary', findings: [{ seq: 17, kind: 'plan-drift' }] }
    if (body.parts.includes('delegation')) {
      out.delegation = {
        branchCount: 1, peakConcurrency: 1, serialWaitMs: 0, overlapRate: 0,
        reviewLoopCount: 0, completedReviewLoopCount: 0, findingCount: 0,
        concurrency: [], reviewLoops: [], findings: [],
        branches: [
          { source: 'codex', dispatchSeq: 2, dispatchedAt: 1, status: 'completed', childId: 'ext:codex:sub-1', label: 'Sub worker' },
          { source: 'paseo', dispatchSeq: 3, dispatchedAt: 2, status: 'failed', childId: 'ext:paseo@citrus:sub-2' },
          { source: 'claude', dispatchSeq: 4, dispatchedAt: 3, status: 'completed', childId: 'ext:claude:sub-3', label: 'Claude child' },
          { source: 'claude', dispatchSeq: 5, dispatchedAt: 4, status: 'completed', childId: 'plain-child', label: 'Plain' },
        ],
      }
    }
    const value = Object.keys(out).length === 0 ? null : { version: 1, sessionId: body.sessionId, parts: out }
    return Promise.resolve(Response.json({ ok: true, value }))
  })
  vi.stubGlobal('fetch', fetch)
  const tabs = queryAll(view.container, '.lc-ext-tabs button')
  expect(tabs.map(text)).toEqual(['Context', 'Fleet', 'Analysis'])
  await click(tabs[2])
  expect(text(query(view.container, '.lc-analysis-fidelity-summary'))).toBe('Summary')
  await click(query(view.container, '.lc-analysis-action'))
  expect(text(query(view.container, '.lc-ext-tabs [aria-pressed=true]'))).toBe('Context')
  expect(takeContextFocusRequest(full.id)).toEqual({ mode: 'step', seq: 17, overview: false })
  await click(query(view.container, '[data-return="1"]'))
  expect(text(query(view.container, '.lc-ext-tabs [aria-pressed=true]'))).toBe('Analysis')
  await click(query(view.container, '.lc-an-preview-card .lc-an-link-btn'))
  const openBtns = queryAll(view.container, '.lc-an-fleet-actions button:last-child')
  for (const btn of openBtns) await click(btn)
  expect(onOpenExternal).toHaveBeenCalledWith(expect.objectContaining({ id: 'ext:codex:sub-1', source: 'codex', title: 'Sub worker' }))
  expect(onOpenExternal).toHaveBeenCalledWith(expect.objectContaining({ id: 'ext:paseo@citrus:sub-2', source: 'paseo', hostId: 'citrus', fidelity: 'metadata-only', cotFidelity: 'none' }))
  expect(onOpenExternal).toHaveBeenCalledWith(expect.objectContaining({ id: 'plain-child', source: 'codex', title: 'Plain' }))
  await click(query(view.container, '.lc-ext-back'))
  expect(onBack).toHaveBeenCalledTimes(1)
  await view.unmount()

  const metadata = await mount(h(ExternalInspector, { ...props, row: stub }))
  expect(text(query(metadata.container, 'h1'))).toBe(stub.id)
  expect(queryAll(metadata.container, '.lc-ext-badge').map(text)).toEqual(['Paseo', 'Metadata only'])
  expect(text(query(metadata.container, '.lc-ext-metadata'))).toContain('read-only metadata')
  expect(queryAll(metadata.container, '.lc-ext-path')).toHaveLength(0)
  await click(queryAll(metadata.container, '.lc-ext-tabs button')[2])
  expect(text(query(metadata.container, '.lc-ext-metadata'))).toContain('read-only metadata')
  expect(fetch).toHaveBeenCalledTimes(4)
  await click(queryAll(metadata.container, '.lc-ext-tabs button')[1])
  expect(text(query(metadata.container, '.lc-ext-scroll'))).toBe('Fleet body')
  await metadata.unmount()
})

test('uses full-scope counts, sends the filter across the overview, and returns to the same filter', async () => {
  const rows = panelRows().slice(0, 2)
  rows[0] = { ...rows[0], ...full, source: undefined, updatedAt: rows[0].updatedAt }
  const calls = stubPanelRoutes({
    rows,
    summary: body => ({
      revision: 'summary-ext', pricingReady: true,
      summary: panelSummaryRaw({
        sessions: scopeOf(body).source === 'codex' ? 1 : 2,
        sourceCounts: { dsh: 1, codex: 1, paseo: 1, claude: -1, antigravity: 2.5 },
        sourceAllCount: 2,
      }),
    }),
    page: body => panelPageValue(body, scopeOf(body).source === 'codex' ? rows.slice(0, 1) : rows),
  })
  const baseFetch = globalThis.fetch
  vi.stubGlobal('fetch', (route: RequestInfo, init: RequestInit) => String(route).endsWith('/external/sources')
    ? Promise.resolve(Response.json({ ok: true, value: {
      sources: [{ source: 'claude', enabled: true }, { source: 'antigravity', enabled: false }, { enabled: true }, null],
    } }))
    : String(route).endsWith('/analysis')
      ? Promise.resolve(Response.json({ ok: true, value: {
        version: 1, sessionId: full.id, revision: 'external-audit', parts: {
          cot: { cotFidelity: 'summary', findings: [] },
        },
      } }))
      : baseFetch(route, init))
  const open = vi.fn()
  const create = vi.fn().mockResolvedValue('audit')
  const ctx = makeCtx({ create })
  ctx.setService('uiWorkspace', { openSession: open })
  const { m } = await openPanel(ctx, {}, settingsWith({ agentTools: 'on' }))
  const buttons = () => queryAll(m.container, '.lc-ext-filters button')
  await until(() => buttons().length === 5, 'source list did not land')
  expect(buttons().map(text)).toEqual(['All2', 'DSH1', 'Claude0', 'Codex1', 'Paseo1'])
  expect(queryAll(m.container, '.lc-ext-hosts')).toHaveLength(0)
  expect(scopeOf(overviewBodies(calls, 'summary')[0])).not.toHaveProperty('source')
  await typeText(query<HTMLInputElement>(m.container, 'input.lc-ov-search'), 'fix')
  await click(buttons()[3])
  await until(() => overviewBodies(calls, 'page').some(body => scopeOf(body).source === 'codex'), 'page stayed unfiltered')
  expect(overviewBodies(calls, 'page').at(-1)).toMatchObject({ scope: { query: 'fix' } })
  for (const part of ['summary', 'days', 'page', 'tally', 'projects']) {
    expect(overviewBodies(calls, part).at(-1)).toMatchObject({ scope: { source: 'codex' } })
  }
  const cards = () => queryAll(m.container, '.lc-ov-session')
  await until(() => cards().length === 1, 'filtered card did not land')
  expect(buttons().map(text)).toEqual(['All2', 'DSH1', 'Claude0', 'Codex1', 'Paseo1'])
  expect(text(cards()[0])).toContain('Summary CoT')
  await click(query(m.container, '.lc-ov-pagehead .lc-agent-trigger'))
  const stored = () => JSON.parse(localStorage.getItem('dsh.conversation.audit') ?? '{}').draft as string
  expect(stored()).toContain('Source Codex')
  expect(stored()).toContain('Query fix')
  expect(stored()).toContain('Sessions 1')
  expect(stored()).toContain(`sessionId ${full.id} · Title ${full.title} · Source codex`)
  open.mockClear()
  const scroll = query(m.container, '.lc-ov-pagescroll')
  await act(async () => {
    scroll.scrollTop = 125
    scroll.dispatchEvent(new Event('scroll'))
  })
  await click(cards()[0])
  expect(queryAll(m.container, '.lc-ov-grid')).toHaveLength(0)
  expect(open).not.toHaveBeenCalled()
  await click(query(m.container, '.lc-ext-tabs button:last-child'))
  await until(() => m.container.querySelector('.lc-an-health') !== null, 'external analysis snapshot did not land')
  await click(query(m.container, '.lc-an-subnav .lc-agent-trigger'))
  expect(create).toHaveBeenLastCalledWith({ cwd: full.cwd })
  expect(open).toHaveBeenCalledExactlyOnceWith('audit')
  expect(stored()).toContain(`sessionId ${full.id}`)
  expect(stored()).toContain(`Title ${full.title} · Source codex`)
  await click(query(m.container, '.lc-ext-back'))
  expect(query(m.container, '.lc-ov-pagescroll').scrollTop).toBe(125)
  expect(text(query(m.container, '.lc-ext-filters [aria-pressed=true]'))).toBe('Codex1')
  await click(buttons()[0])
  await typeText(query<HTMLInputElement>(m.container, 'input.lc-ov-search'), '')
  await until(() => cards().length === 2, 'clearing the filter did not restore the grid')
  expect(scopeOf(overviewBodies(calls, 'page').at(-1)!)).not.toHaveProperty('source')
  await m.unmount()
  localStorage.removeItem('dsh.conversation.audit')
  ctx.dispose()
})

test('uses host totals across the overview and refreshes the open inspector without losing the filters or scroll', async () => {
  const id = 'ext:codex@remote-1:thread'
  const rows = panelRows().slice(0, 2)
  const initial = { ...rows[0], id, source: 'codex' as const, hostId: 'remote-1', fidelity: 'metadata-only' as const }
  rows[0] = initial
  const calls = stubPanelRoutes({
    rows,
    summary: () => ({
      revision: 'summary-host', pricingReady: true,
      summary: panelSummaryRaw({
        sourceCounts: { dsh: 1, codex: 1 },
        hostCounts: { local: 1, 'remote-1': 7, 'remote-3': 2 },
        hostLabels: { 'remote-1': 'GPU runner' },
      }),
    }),
    page: body => {
      const host = scopeOf(body).host
      const visible = host === undefined ? rows : rows.filter(row => (row.hostId ?? 'local') === host)
      return panelPageValue(body, visible)
    },
  })
  const baseFetch = globalThis.fetch
  const capabilities = vi.fn(() => Promise.resolve(Response.json({
    ok: true, value: {
      sources: [{ source: 'codex', enabled: true }],
      remotes: [
        { hostId: 'remote-1', label: 'Ignored older label', transport: 'ssh', status: 'syncing' },
        { hostId: 'remote-2', label: 'Relay', transport: 'relay', status: 'offline' },
      ],
    },
  })))
  vi.stubGlobal('fetch', (route: RequestInfo, init: RequestInit) => String(route).endsWith('/external/sources')
    ? capabilities()
    : String(route).endsWith('/external/prepare')
      ? Promise.resolve(Response.json({ ok: true, value: { status: 'metadata-only' } }))
      : baseFetch(route, init))
  const ctx = makeCtx({ create: vi.fn().mockResolvedValue('host-audit') })
  ctx.setService('uiWorkspace', { openSession: vi.fn() })
  const { m } = await openPanel(ctx, {}, settingsWith({ agentTools: 'on' }))
  const audit = async (): Promise<string> => {
    await click(query(m.container, '.lc-ov-pagehead .lc-agent-trigger'))
    return JSON.parse(localStorage.getItem('dsh.conversation.host-audit') ?? '{}').draft as string
  }
  const hosts = () => queryAll<HTMLButtonElement>(m.container, '.lc-ext-hosts button')
  const cards = () => queryAll(m.container, '.lc-ov-session')
  await until(() => hosts().length === 5, 'remote hosts did not land')
  expect(query(m.container, '.lc-ext-hosts').getAttribute('aria-label')).toBe('Host')
  expect(capabilities).toHaveBeenCalledTimes(1)
  expect(hosts().map(text)).toEqual(['All hosts', 'Local1', 'GPU runner7', 'Relay0', 'remote-32'])
  expect(hosts().map(button => button.title)).toEqual(['', '', 'Syncing remote mirror', 'Remote host offline', ''])
  expect(scopeOf(overviewBodies(calls, 'summary')[0])).not.toHaveProperty('host')
  await click(hosts()[1])
  await until(() => scopeOf(overviewBodies(calls, 'page').at(-1)!).host === 'local', 'local scope did not land')
  expect(await audit()).toContain('Source All · local')
  await click(hosts()[2])
  await click(query(m.container, '.lc-ext-filters button[aria-label="Codex 1"]'))
  await until(() => cards().length === 1 && text(cards()[0]).includes('remote-1')
    && ['summary', 'days', 'page', 'tally', 'projects'].every(part => {
      const scope = scopeOf(overviewBodies(calls, part).at(-1)!)
      return scope.host === 'remote-1' && scope.source === 'codex'
    }), 'host and source did not reach all overview parts')
  expect(text(query(cards()[0], '.lc-ext-host'))).toBe('remote-1')
  expect(await audit()).toContain('Source Codex · GPU runner')
  const scroll = query(m.container, '.lc-ov-pagescroll')
  await act(async () => {
    scroll.scrollTop = 161
    scroll.dispatchEvent(new Event('scroll'))
  })
  await click(cards()[0])
  expect(text(query(m.container, '.lc-ext-metadata'))).toContain('read-only metadata')
  expect(text(query(m.container, '.lc-ext-host'))).toBe('remote-1')

  rows[0] = { ...initial, fidelity: 'full' }
  const pageRequests = overviewBodies(calls, 'page').length
  invalidate('overview')
  await until(() => overviewBodies(calls, 'page').length > pageRequests
    && queryAll(m.container, '.lc-ext-metadata').length === 0, 'inspector fidelity did not refresh')
  expect(text(query(m.container, 'h1'))).toBe(initial.title)
  expect(text(query(m.container, '.lc-ext-host'))).toBe('remote-1')

  rows[0] = { ...rows[0], hostLabel: 'GPU runner' }
  invalidate('overview')
  await until(() => text(query(m.container, '.lc-ext-host')) === 'GPU runner', 'inspector host label did not refresh')
  expect(text(query(m.container, 'h1'))).toBe(initial.title)

  rows[0] = { ...rows[0], title: 'Mirrored thread' }
  invalidate('overview')
  await until(() => text(query(m.container, 'h1')) === 'Mirrored thread', 'inspector title did not refresh')
  const refreshedRequests = overviewBodies(calls, 'page').length
  rows.shift()
  invalidate('overview')
  await until(() => overviewBodies(calls, 'page').length > refreshedRequests, 'overview page was not refreshed')
  expect(text(query(m.container, 'h1'))).toBe('Mirrored thread')
  expect(text(query(m.container, '.lc-ext-host'))).toBe('GPU runner')
  rows.unshift({ ...initial, title: 'Mirrored thread', fidelity: 'full', hostLabel: 'GPU runner' })

  await click(query(m.container, '.lc-ext-back'))
  expect(query(m.container, '.lc-ov-pagescroll').scrollTop).toBe(161)
  expect(text(query(m.container, '.lc-ext-filters [aria-pressed=true]'))).toBe('Codex1')
  expect(text(query(m.container, '.lc-ext-hosts [aria-pressed=true]'))).toBe('GPU runner7')
  await click(hosts()[0])
  await until(() => !Object.hasOwn(scopeOf(overviewBodies(calls, 'page').at(-1)!), 'host'), 'clearing the host did not remove the scope')
  await m.unmount()
  localStorage.removeItem('dsh.conversation.host-audit')
  ctx.dispose()
})

test('renders summary fidelity and allows read-only inspection of archived external cards', async () => {
  const Card = makeOverviewCard(makeKit())
  const onOpen = vi.fn()
  const row = { ...full, fidelity: 'summary-only' as const, cotFidelity: 'none' as const,
    archived: true, current: false, running: false, turns: 0, tokens: 0, total: 0, parts: [], costUsd: null }
  const m = await mount(h(Card, { row, onOpen, now: 1, costLabel: '$0' }))
  expect(queryAll(m.container, '.lc-ext-badge').map(text)).toEqual(['Codex', 'Paseo', 'Summary only'])
  expect(query(m.container, '.lc-ov-archived').getAttribute('title')).toBeNull()
  await click(query(m.container, 'button'))
  await flush()
  expect(onOpen).toHaveBeenCalledWith(row.id)
  await m.unmount()
})

test('localizes every external UI label in all eight dictionaries and preserves interpolation', () => {
  expect(Object.keys(DICTS).sort()).toEqual(['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'])
  const keys = (Object.keys(DICTS.en) as (keyof typeof DICTS.en)[])
    .filter(key => key.startsWith('external.') || key.startsWith('settings.external.'))
  expect(keys).toHaveLength(30)
  for (const key of keys) {
    const labels = Object.values(DICTS).map(dictionary => dictionary[key])
    expect(labels.every(label => label.trim().length > 0)).toBe(true)
    expect(new Set(labels).size).toBeGreaterThan(6)
  }
  for (const locale of Object.keys(DICTS) as (keyof typeof DICTS)[]) {
    const { t } = makeKit(locale)
    const label = t('settings.external.directory', { source: 'Codex' })
    expect(label).toContain('Codex')
    expect(label).not.toContain('{source}')
  }
})

test('shows source counts when capability discovery fails and preserves the clear action if capability disappears', async () => {
  const { OverviewSources } = await import('../../../src/client/components/overviewSources')
  const translate = makeKit().t
  const onChange = vi.fn()
  const filters = { onChange, host: 'all', onHostChange: vi.fn(), t: translate }
  const summary = {
    ...panelSummaryRaw({ sessions: 3 }),
    sourceCounts: { claude: 2 },
  } as unknown as NonNullable<Parameters<typeof OverviewSources>[0]['summary']>
  const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true, value: {} }))
  vi.stubGlobal('fetch', fetch)
  const m = await mount(h(OverviewSources, { ...filters, summary, source: 'all' }))
  const buttonText = () => queryAll(m.container, 'button').map(text)
  expect(buttonText()).toEqual(['All3', 'DSH0', 'Claude2'])
  await m.update(h(OverviewSources, { ...filters, summary, source: 'codex' }))
  expect(buttonText()).toEqual(['All', 'DSH0', 'Claude2', 'Codex0'])
  await m.update(h(OverviewSources, { ...filters, summary: null, source: 'codex' }))
  expect(buttonText()).toEqual(['All', 'DSH', 'Codex'])
  await click(query(m.container, 'button'))
  expect(onChange).toHaveBeenCalledWith('all')
  await m.update(h(OverviewSources, { ...filters, summary: null, source: 'all', host: 'local' }))
  expect(buttonText()).toEqual(['All hosts', 'Local'])
  expect(query(m.container, '.lc-ext-hosts [aria-pressed=true]').textContent).toBe('Local')
  await m.unmount()

  let resolve!: (response: Response) => void
  const pending = new Promise<Response>(done => { resolve = done })
  fetch.mockReturnValueOnce(pending)
  const noCounts = { ...summary, sourceCounts: {} }
  const closing = await mount(h(OverviewSources, { ...filters, summary: noCounts, source: 'all' }))
  expect(queryAll(closing.container, 'button')).toHaveLength(0)
  const signal = fetch.mock.calls.at(-1)?.[1]?.signal as AbortSignal
  await closing.unmount()
  expect(signal.aborted).toBe(true)
  resolve(Response.json({ ok: true, value: { sources: [] } }))
  await flush()
})

test('decodes host capabilities from a single request and ignores malformed entries', async () => {
  const valid = { hostId: 'runner', label: ' Runner ', transport: 'ssh', status: 'ready', lastSyncAt: 500 }
  const fetch = vi.fn(() => Promise.resolve(Response.json({
    ok: true, value: {
      sources: [{ source: 'unknown', enabled: true }, { source: 'paseo', enabled: true }],
      remotes: [
        null, { ...valid, hostId: 'not/a/host' }, { ...valid, hostId: 'all' }, { ...valid, hostId: 'local' },
        { ...valid, label: ' ' }, { ...valid, label: 42 }, { ...valid, transport: 'http' }, { ...valid, status: 'unknown' },
        valid, {
          hostId: 'other', label: 'Other', transport: 'relay', status: 'syncing',
          phase: 'metadata', syncedFiles: 12, totalFiles: 40,
        },
        {
          ...valid, hostId: 'offline', status: 'offline', lastSyncAt: -3,
          phase: 'bad', syncedFiles: -1, totalFiles: 1.5,
        },
      ],
    },
  })))
  vi.stubGlobal('fetch', fetch)
  expect(await readExternalCapabilities()).toEqual({
    enabled: ['paseo'],
    remotes: [
      { ...valid, label: 'Runner' },
      { hostId: 'other', label: 'Other', transport: 'relay', status: 'syncing', phase: 'metadata', syncedFiles: 12, totalFiles: 40 },
      { hostId: 'offline', label: 'Runner', transport: 'ssh', status: 'offline' },
    ],
  })
  expect(fetch).toHaveBeenCalledExactlyOnceWith('api/dsh-context/external/sources', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  })
  await readExternalCapabilities(undefined, 'runner')
  expect(fetch).toHaveBeenLastCalledWith('api/dsh-context/external/sources', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ syncHost: 'runner' }),
  })
  await readExternalCapabilities(undefined, 'local')
  expect(fetch).toHaveBeenLastCalledWith('api/dsh-context/external/sources', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  })
})

test('refreshes remote status in a visible overview without overlapping capability reads', async () => {
  const { OverviewSources } = await import('../../../src/client/components/overviewSources')
  vi.useFakeTimers()
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  let resolve!: (response: Response) => void
  const fetch = vi.fn()
    .mockImplementationOnce(() => new Promise<Response>(done => { resolve = done }))
    .mockImplementation(() => Promise.resolve(Response.json({
      ok: true, value: { sources: [], remotes: [{ hostId: 'runner', label: 'Runner', transport: 'relay', status: 'offline' }] },
    })))
  vi.stubGlobal('fetch', fetch)
  const m = await mount(h(OverviewSources, {
    summary: panelSummaryRaw({ sourceCounts: {}, hostCounts: { runner: 1 } }) as unknown as NonNullable<Parameters<typeof OverviewSources>[0]['summary']>,
    source: 'all', host: 'all', onChange: vi.fn(), onHostChange: vi.fn(), t: makeKit().t,
  }))
  await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
  expect(fetch).toHaveBeenCalledTimes(1)
  await act(async () => {
    resolve(Response.json({ ok: true, value: { sources: [] } }))
  })
  visibility.mockReturnValue('hidden')
  await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
  expect(fetch).toHaveBeenCalledTimes(1)
  visibility.mockReturnValue('visible')
  await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
  expect(query(m.container, 'button[title="Remote host offline"]').getAttribute('aria-label')).toBe('Runner 1')
  await m.unmount()
  visibility.mockRestore()
})

test('clears capabilities when external sources are disabled and leaves no interval without remotes', async () => {
  const { OverviewSources } = await import('../../../src/client/components/overviewSources')
  type Summary = NonNullable<Parameters<typeof OverviewSources>[0]['summary']>
  vi.useFakeTimers()
  const interval = vi.spyOn(globalThis, 'setInterval')
  const filters = { onChange: vi.fn(), host: 'all', onHostChange: vi.fn(), source: 'all' as const, t: makeKit().t }
  const native = panelSummaryRaw() as unknown as Summary
  const external = { ...native, sourceCounts: {} }
  const fetch = vi.fn()
    .mockImplementationOnce(() => Promise.resolve(Response.json({ ok: true, value: {
      sources: [{ source: 'paseo', enabled: true }],
      remotes: [{ hostId: 'runner', label: 'Runner', transport: 'relay', status: 'offline' }],
    } })))
    .mockImplementation(() => Promise.resolve(Response.json({ ok: true, value: { sources: [] } })))
  vi.stubGlobal('fetch', fetch)
  const m = await mount(h(OverviewSources, { ...filters, summary: native }))
  expect(fetch).not.toHaveBeenCalled()
  expect(interval).not.toHaveBeenCalled()

  await m.update(h(OverviewSources, { ...filters, summary: external }))
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(queryAll(m.container, '.lc-ext-filters button').map(text)).toContain('Paseo0')
  expect(text(query(m.container, 'button[title="Remote host offline"]'))).toBe('Runner')
  expect(interval).toHaveBeenCalledTimes(1)

  await m.update(h(OverviewSources, { ...filters, summary: native }))
  expect(queryAll(m.container, '.lc-ext-hosts, .lc-ext-filters')).toHaveLength(0)
  await act(async () => { await vi.advanceTimersByTimeAsync(90_000) })
  expect(fetch).toHaveBeenCalledTimes(1)

  await m.update(h(OverviewSources, { ...filters, summary: external }))
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(queryAll(m.container, '.lc-ext-hosts, .lc-ext-filters')).toHaveLength(0)
  expect(interval).toHaveBeenCalledTimes(1)
  await act(async () => { await vi.advanceTimersByTimeAsync(90_000) })
  expect(fetch).toHaveBeenCalledTimes(2)
  await m.unmount()
  interval.mockRestore()
})

test.each([
  { hostCounts: { runner: 1 } },
  { hostLabels: { runner: 'Runner' } },
])('refreshes capabilities once when the overview first reports %o', async (evidence) => {
  const { OverviewSources } = await import('../../../src/client/components/overviewSources')
  type Summary = NonNullable<Parameters<typeof OverviewSources>[0]['summary']>
  const summary = panelSummaryRaw({ sourceCounts: {} }) as unknown as Summary
  const filters = { onChange: vi.fn(), host: 'all', onHostChange: vi.fn(), source: 'all' as const, t: makeKit().t }
  const fetch = vi.fn()
    .mockImplementationOnce(() => Promise.resolve(Response.json({ ok: true, value: { sources: [] } })))
    .mockImplementation(() => Promise.resolve(Response.json({ ok: true, value: {
      sources: [],
      remotes: [{ hostId: 'runner', label: 'Runner', transport: 'ssh', status: 'syncing' }],
    } })))
  vi.stubGlobal('fetch', fetch)
  const m = await mount(h(OverviewSources, { ...filters, summary }))
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(queryAll(m.container, '.lc-ext-hosts')).toHaveLength(0)

  await m.update(h(OverviewSources, { ...filters, summary: { ...summary, ...evidence } }))
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(text(query(m.container, 'button[title="Syncing remote mirror"]'))).toContain('Runner')
  await m.update(h(OverviewSources, { ...filters, summary: { ...summary, ...evidence, sessions: 5 } }))
  expect(fetch).toHaveBeenCalledTimes(2)
  await m.unmount()
})

test('renders remote sync progress phases, fast-polls while syncing, invalidates overview, and retries offline hosts', async () => {
  const { OverviewSources } = await import('../../../src/client/components/overviewSources')
  const { subscribeInvalidations } = await import('../../../src/client/invalidation')
  type Summary = NonNullable<Parameters<typeof OverviewSources>[0]['summary']>
  vi.useFakeTimers()
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const invalidated = vi.fn()
  const headsInvalidated = vi.fn()
  const stop = subscribeInvalidations(event => {
    if (event.kind === 'overview') invalidated()
    if (event.kind === 'heads') headsInvalidated()
  })
  const responses = [
    [{ hostId: 'citrus', label: 'Citrus', transport: 'relay', status: 'idle' }],
    [{ hostId: 'citrus', label: 'Citrus', transport: 'relay', status: 'syncing', phase: 'connecting' }],
    [{ hostId: 'citrus', label: 'Citrus', transport: 'relay', status: 'syncing', phase: 'listing' }],
    [{ hostId: 'citrus', label: 'Citrus', transport: 'relay', status: 'syncing', phase: 'metadata', syncedFiles: 10, totalFiles: 40 }],
    [{ hostId: 'citrus', label: 'Citrus', transport: 'relay', status: 'syncing', phase: 'metadata', syncedFiles: 20, totalFiles: 40 }],
    [{ hostId: 'citrus', label: 'Citrus', transport: 'relay', status: 'syncing', phase: 'metadata', syncedFiles: 30, totalFiles: 40 }],
    [{ hostId: 'citrus', label: 'Citrus', transport: 'relay', status: 'syncing', phase: 'metadata', syncedFiles: 40, totalFiles: 40 }],
    [{ hostId: 'citrus', label: 'Citrus', transport: 'relay', status: 'syncing', phase: 'transcripts', syncedFiles: 3, totalFiles: 6 }],
    [{ hostId: 'citrus', label: 'Citrus', transport: 'relay', status: 'offline' }],
    [{ hostId: 'citrus', label: 'Citrus', transport: 'relay', status: 'offline' }],
    [{ hostId: 'citrus', label: 'Citrus', transport: 'relay', status: 'offline' }],
    [{ hostId: 'citrus', label: 'Citrus', transport: 'relay', status: 'syncing', phase: 'connecting' }],
    [{ hostId: 'citrus', label: 'Citrus', transport: 'relay', status: 'ready', lastSyncAt: 10 }],
    [],
    [],
  ]
  const fetch = vi.fn(() => {
    const remotes = responses.shift() ?? [{ hostId: 'citrus', label: 'Citrus', transport: 'relay', status: 'ready', lastSyncAt: 10 }]
    return Promise.resolve(Response.json({ ok: true, value: { sources: [], remotes } }))
  })
  vi.stubGlobal('fetch', fetch)
  const summary = panelSummaryRaw({ sourceCounts: {} }) as unknown as Summary
  const props = { summary, source: 'all' as const, host: 'all', onChange: vi.fn(), onHostChange: vi.fn(), remoteConfigKey: 'a', t: makeKit().t }
  const m = await mount(h(OverviewSources, props))
  expect(text(query(m.container, '.lc-ext-sync-text'))).toContain('Connecting to Citrus')
  expect(query(m.container, '.lc-ext-sync-fill-indet')).toBeTruthy()
  expect(invalidated).not.toHaveBeenCalled()

  await act(async () => { await vi.advanceTimersByTimeAsync(2_500) })
  expect(text(query(m.container, '.lc-ext-sync-text'))).toContain('Connecting to Citrus')
  expect(invalidated).toHaveBeenCalledTimes(1)
  expect(headsInvalidated).toHaveBeenCalledTimes(1)

  await act(async () => { await vi.advanceTimersByTimeAsync(2_500) })
  expect(text(query(m.container, '.lc-ext-sync-text'))).toContain('Listing sessions on Citrus')
  expect(invalidated).toHaveBeenCalledTimes(1)

  await act(async () => { await vi.advanceTimersByTimeAsync(2_500) })
  expect(text(query(m.container, '.lc-ext-sync-text'))).toContain('Syncing Citrus metadata (10/40)')
  expect((query(m.container, '.lc-ext-sync-fill') as HTMLElement).style.width).toBe('25%')
  expect(invalidated).toHaveBeenCalledTimes(1)

  await act(async () => { await vi.advanceTimersByTimeAsync(7_500) })
  expect(text(query(m.container, '.lc-ext-sync-text'))).toContain('Syncing Citrus metadata (40/40)')
  expect(invalidated).toHaveBeenCalledTimes(1)

  await act(async () => { await vi.advanceTimersByTimeAsync(2_500) })
  expect(text(query(m.container, '.lc-ext-sync-text'))).toContain('Syncing Citrus transcripts (3/6)')
  expect((query(m.container, '.lc-ext-sync-fill') as HTMLElement).style.width).toBe('50%')
  expect(invalidated).toHaveBeenCalledTimes(2)
  expect(headsInvalidated).toHaveBeenCalledTimes(2)

  await act(async () => { await vi.advanceTimersByTimeAsync(2_500) })
  expect(text(query(m.container, '.lc-ext-sync-text'))).toContain('Could not reach Citrus')
  await click(query(m.container, '.lc-ext-sync-retry'))
  expect(fetch).toHaveBeenLastCalledWith('api/dsh-context/external/sources', expect.objectContaining({
    body: JSON.stringify({ syncHost: 'citrus' }),
  }))
  await act(async () => { await vi.advanceTimersByTimeAsync(2_500) })
  expect(text(query(m.container, '.lc-ext-sync-text'))).toContain('Could not reach Citrus')
  await click(query(m.container, '.lc-ext-sync-retry'))
  expect(text(query(m.container, '.lc-ext-sync-text'))).toContain('Connecting to Citrus')
  await act(async () => { await vi.advanceTimersByTimeAsync(2_500) })
  expect(queryAll(m.container, '.lc-ext-sync-strip')).toHaveLength(0)
  expect(queryAll(m.container, '.lc-ext-host-dot')).toHaveLength(0)

  const callsBeforeConfig = fetch.mock.calls.length
  await m.update(h(OverviewSources, { ...props, remoteConfigKey: '|on' }))
  expect(queryAll(m.container, '.lc-ext-sync-strip')).toHaveLength(0)
  await act(async () => { await vi.advanceTimersByTimeAsync(2_500) })
  expect(fetch).toHaveBeenCalledTimes(callsBeforeConfig + 2)
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
  expect(fetch).toHaveBeenCalledTimes(callsBeforeConfig + 2)
  await m.unmount()
  stop()
  visibility.mockRestore()
})

test('opens cross-harness Fleet members in the inspector and retains native navigation for DSH members', async () => {
  const { makeFleetView } = await import('../../../src/client/components/fleetView')
  const { projectionsFor, richTimeline } = await import('./contextViewHarness')
  const root = { ...full, id: 'ext:codex@remote-1:thread', hostId: 'remote-1', hostLabel: 'GPU runner' }
  const child = {
    ...stub, id: 'ext:paseo@other:worker', parentId: root.id, title: 'Paseo child', cwd: '/work/worker',
    source: 'paseo', cotFidelity: 'none', hostId: 'other', hostLabel: 'Other host',
  }
  const native = { id: 'native-agent', parentId: root.id, updatedAt: 3 }
  const linked = { id: 'ext:claude@remote-1:linked', label: 'Fallback Claude', createdAt: 5 }
  const orphan = { id: 'ext:paseo@remote-1:orphan', name: 'Fallback Paseo' }
  const ids = [child.id, native.id, linked.id, orphan.id, 'ext:codex@relay:unknown', 'ext:codex:local',
    'ext:codex@all:reserved', 'ext:paseo@local:reserved', 'plugin-target']
  const delegates = ids.map((to, i) => ({ seq: i + 1, time: 10 + i, to, mode: i === 1 ? 'one-shot' : 'external' }))
  const detail = { messages: [], delegations: delegates, truncated: false }
  vi.stubGlobal('fetch', (route: RequestInfo, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { summary?: boolean; sessionId?: string; batch?: { ids: string[] } }
    let value: unknown = null
    if (String(route).endsWith('/fleet')) {
      if (body.batch !== undefined) value = { rows: {}, missing: body.batch.ids, total: body.batch.ids.length }
      else if (body.summary === true) {
        value = {
          rootId: root.id, detail, familySize: ids.length + 1, counts: {},
          family: [root, child, native, { id: '' }, null],
          members: [{ id: root.id }, { id: child.id }, linked, orphan],
        }
      } else value = { messages: [], truncated: false }
    }
    return Promise.resolve(Response.json({ ok: true, value }))
  })
  const openSession = vi.fn()
  const refreshSubagents = vi.fn()
  const ctx = makeCtx({ refreshSubagents })
  ctx.setService('uiWorkspace', { openSession })
  const openExternal = vi.fn()
  const kit = makeKit()
  const Fleet = makeFleetView(ctx as never, kit, { headOf: async () => null })
  const m = await mount(h(Fleet, {
    sessionId: root.id, externalRow: root, onOpenExternal: openExternal, useProjection: projectionsFor(richTimeline()),
  }))
  await until(() => queryAll(m.container, '.lc-agent-card').length === 5, 'family graph did not land')
  expect(text(query(m.container, '[data-agent="' + child.id + '"]'))).toContain('Paseo child')
  expect(refreshSubagents).not.toHaveBeenCalled()
  const items = () => queryAll(m.container, '.lc-comms-event[data-kind=delegation] .lc-comms-hit')
  await until(() => items().length === ids.length, 'delegations did not land')
  for (const id of ids) {
    const event = items().find(node => node.closest('.lc-comms-event')?.getAttribute('data-comms-key')?.includes(id))
    expect(event).toBeDefined()
    await click(event!)
    const actions = queryAll(m.container, '.lc-pulse-delegation-actions button')
    if (id === 'plugin-target') {
      expect(actions).toHaveLength(1)
    } else {
      await click(actions.at(-1)!)
    }
  }
  expect(openExternal.mock.calls.map(([row]) => row)).toEqual([
    child,
    { id: linked.id, title: linked.label, updatedAt: 5, hostId: 'remote-1', hostLabel: 'GPU runner' },
    { id: orphan.id, title: orphan.name, updatedAt: 0, fidelity: 'metadata-only', hostId: 'remote-1', hostLabel: 'GPU runner' },
    { id: 'ext:codex@relay:unknown', updatedAt: 0, hostId: 'relay' },
    { id: 'ext:codex:local', updatedAt: 0 },
    { id: 'ext:codex@all:reserved', updatedAt: 0 },
    { id: 'ext:paseo@local:reserved', updatedAt: 0, fidelity: 'metadata-only' },
  ])
  expect(openSession).toHaveBeenCalledTimes(1)
  const childTask = '[data-task="' + child.id + '"]'
  await click(query(m.container, childTask + ' .lc-pulse-work-focus'))
  await click(query(m.container, childTask + ' .lc-pulse-work-actions button'))
  expect(openExternal).toHaveBeenLastCalledWith(child)
  const openResource = vi.fn()
  ctx.setService('sidebarRight', { openResource })
  await m.update(h(Fleet, { sessionId: root.id, externalRow: root, useProjection: projectionsFor(richTimeline()) }))
  const actions = queryAll(m.container, childTask + ' .lc-pulse-work-actions button')
  expect(actions).toHaveLength(2)
  for (const action of actions) await click(action)
  expect(openResource).not.toHaveBeenCalled()
  expect(openSession).toHaveBeenCalledTimes(1)
  expect(localStorage.getItem('dsh.conversation.' + child.id)).toBeNull()
  await m.unmount()
  ctx.dispose()
})

test('synthesizes token usage from folded cost only for external sessions without a projection', async () => {
  const { useContextSession } = await import('../../../src/client/sessionData')
  const { resetTimelineDetailStores } = await import('../../../src/client/timelineSource')
  const { richTimeline } = await import('./contextViewHarness')
  const cost = {
    openai: {
      'gpt-5': {
        peak: { uncached: 100, output: 40, cacheRead: 200, cacheWrite: 10 },
        off: { uncached: 50, output: 10, cacheRead: 300, cacheWrite: 5 },
      },
    },
  }
  const head = richTimeline({ cost, detailRev: 1 })
  vi.stubGlobal('fetch', (route: RequestInfo) => String(route).endsWith('/facts')
    ? Promise.resolve(Response.json({
      ok: true,
      value: { rev: 1, parts: { head, series: head.requests } },
    }))
    : Promise.resolve(Response.json({ ok: true, value: null })))
  let observed: unknown = 'pending'
  function Probe(props: { sessionId: string; useProjection?: (key: string) => unknown }) {
    observed = useContextSession(props).usage
    return h('div', null, observed === null ? 'none' : 'some')
  }
  const ext = await mount(h(Probe, { sessionId: 'ext:codex:usage' }))
  await until(() => text(ext.container) === 'some', 'external usage did not synthesize')
  expect(observed).toEqual({ uncachedInputTokens: 150, outputTokens: 50, cacheReadTokens: 500, cacheWriteTokens: 15 })
  const projected = { uncachedInputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 }
  await ext.update(h(Probe, { sessionId: 'ext:codex:usage', useProjection: key => key === 'tokenUsage' ? projected : undefined }))
  expect(observed).toEqual(projected)
  await ext.unmount()

  const native = await mount(h(Probe, { sessionId: 'native-no-proj' }))
  await flush()
  expect(observed).toBeNull()
  await native.unmount()
  resetTimelineDetailStores()
})

test('prepares remote metadata-only sessions on demand, retries offline hosts, and upgrades seamlessly', async () => {
  const { prepareExternalSession } = await import('../../../src/client/externalSources')
  const { subscribeInvalidations } = await import('../../../src/client/invalidation')
  vi.useFakeTimers()
  const responses: unknown[] = [
    { status: 'syncing' },
    { status: 'syncing', syncedBytes: 1024, totalBytes: 4096 },
    { status: 'syncing', totalBytes: 4096 },
    { status: 'offline' },
    { status: 'ready', sessionId: 'ext:antigravity@citrus:conv-1', fidelity: 'full', cotFidelity: 'plaintext' },
    { status: 'metadata-only' },
    { status: 'bogus' },
  ]
  const fetch = vi.fn(() => Promise.resolve(Response.json({ ok: true, value: responses.shift() ?? null })))
  vi.stubGlobal('fetch', fetch)
  const onOpenExternal = vi.fn()
  const invalidated = vi.fn()
  const stop = subscribeInvalidations(event => { if (event.kind === 'overview') invalidated() })
  const remoteStub: Parameters<typeof ExternalInspector>[0]['row'] = {
    id: 'ext:paseo@citrus:agent-1',
    updatedAt: 50,
    title: 'Remote Antigravity',
    source: 'paseo',
    orchestrator: 'paseo',
    fidelity: 'metadata-only',
    cotFidelity: 'none',
    hostId: 'citrus',
    hostLabel: 'Citrus',
  }
  const ContextView = ({ sessionId }: { sessionId?: string }) => h('div', { className: 'ctx-ready' }, sessionId)
  const FleetView = () => h('div', { className: 'fleet-ready' }, 'fleet')
  const m = await mount(h(ExternalInspector, {
    row: remoteStub, onBack: vi.fn(), onOpenExternal, ContextView, FleetView, t: makeKit().t,
  }))
  expect(text(query(m.container, '.lc-ext-sync-text'))).toContain('Syncing conversation log from Citrus')
  await act(async () => { await vi.advanceTimersByTimeAsync(2_500) })
  expect(text(query(m.container, '.lc-ext-sync-text'))).toContain('(1.0 kB / 4.1 kB)')
  expect((query(m.container, '.lc-ext-sync-fill') as HTMLElement).style.width).toBe('25%')
  const callsBeforeUpdate = fetch.mock.calls.length
  await m.update(h(ExternalInspector, {
    row: { ...remoteStub }, onBack: vi.fn(), onOpenExternal, ContextView, FleetView, t: makeKit().t,
  }))
  expect(fetch).toHaveBeenCalledTimes(callsBeforeUpdate)
  await act(async () => { await vi.advanceTimersByTimeAsync(2_500) })
  expect((query(m.container, '.lc-ext-sync-fill') as HTMLElement).style.width).toBe('0%')
  await act(async () => { await vi.advanceTimersByTimeAsync(2_500) })
  expect(text(query(m.container, '.lc-ext-sync-text'))).toContain('Citrus is offline')
  await click(query(m.container, '.lc-ext-sync-retry'))
  expect(fetch).toHaveBeenLastCalledWith('api/dsh-context/external/prepare', expect.objectContaining({
    body: JSON.stringify({ sessionId: remoteStub.id, force: true }),
  }))
  expect(text(query(m.container, '.ctx-ready'))).toBe('ext:antigravity@citrus:conv-1')
  expect(queryAll(m.container, '.lc-ext-badge').map(text)).toContain('Antigravity')
  expect(onOpenExternal).toHaveBeenCalledWith(expect.objectContaining({
    id: 'ext:antigravity@citrus:conv-1', fidelity: 'full', cotFidelity: 'plaintext',
  }))
  expect(invalidated).toHaveBeenCalledTimes(1)
  await m.unmount()

  const metadataOnly = await mount(h(ExternalInspector, {
    row: { ...remoteStub, hostLabel: undefined }, onBack: vi.fn(), onOpenExternal: vi.fn(), ContextView, FleetView, t: makeKit().t,
  }))
  expect(text(query(metadataOnly.container, '.lc-ext-metadata p'))).toContain('read-only metadata')
  await metadataOnly.unmount()

  expect(await prepareExternalSession(remoteStub.id)).toBeNull()

  fetch.mockResolvedValueOnce(Response.json({
    ok: true, value: { status: 'ready', sessionId: 'ext:codex@citrus:conv-2' },
  }))
  const defaults = await mount(h(ExternalInspector, {
    row: remoteStub, onBack: vi.fn(), onOpenExternal: vi.fn(), ContextView, FleetView, t: makeKit().t,
  }))
  expect(text(query(defaults.container, '.ctx-ready'))).toBe('ext:codex@citrus:conv-2')
  await defaults.unmount()

  let finish!: (response: Response) => void
  fetch.mockImplementationOnce(() => new Promise<Response>(done => { finish = done }))
  const aborted = await mount(h(ExternalInspector, {
    row: remoteStub, onBack: vi.fn(), onOpenExternal: vi.fn(), ContextView, FleetView, t: makeKit().t,
  }))
  await aborted.unmount()
  finish(Response.json({ ok: true, value: { status: 'metadata-only' } }))
  await flush()
  stop()
})

test('StatsContext dashes fleet cost while external subagent heads are still pending and settles once landed', async () => {
  const { makeStatsContext } = await import('../../../src/client/components/statsContext')
  const { COST, NO_COUNTS, NO_FILES, OWN_READ, costCellsOf, deferred, head, makeSeat } = await import('./statsContextHarness')
  const rootId = 'ext:antigravity@citrus:root'
  const kidA = 'ext:codex@citrus:kid-a'
  const kidB = 'ext:codex@citrus:kid-b'
  const headsGate = deferred<Response>()
  vi.stubGlobal('fetch', (route: RequestInfo) => {
    if (String(route).endsWith('/fleet')) {
      return Promise.resolve(Response.json({
        ok: true,
        value: {
          rootId,
          detail: { messages: [] },
          family: [{ id: rootId, updatedAt: 1 }, { id: kidA, parentId: rootId, updatedAt: 2 }],
          members: [{ id: kidA }, { id: kidB }],
        },
      }))
    }
    return headsGate.promise
  })
  const Stats = makeStatsContext(makeKit(), makeSeat({}).seat)
  const m = await mount(h(Stats, {
    counts: NO_COUNTS, files: NO_FILES, tools: [], locale: 'en', sessionId: rootId, cost: COST, costRead: OWN_READ,
  }))
  await flush()
  expect(costCellsOf(m.container)).toEqual(['Fleet?1.0M/—', 'Current Agent?1.0M/$0.30', 'Subagents × 2?0/—'])
  await act(async () => {
    headsGate.resolve(Response.json({ ok: true, value: { [kidA]: { head: head(COST, OWN_READ) } } }))
  })
  await flush()
  expect(costCellsOf(m.container)).toEqual(['Fleet?2.0M/$0.60', 'Current Agent?1.0M/$0.30', 'Subagents × 2?1.0M/$0.30'])
  await m.unmount()

  const { invalidate } = await import('../../../src/client/invalidation')
  const bigRoot = 'ext:antigravity@citrus:big-root'
  const kids = Array.from({ length: 66 }, (_, i) => `ext:codex@citrus:kid-${i}`)
  let failSecond = true
  const headChunks: number[] = []
  vi.stubGlobal('fetch', (route: RequestInfo, init?: RequestInit) => {
    if (String(route).endsWith('/fleet')) {
      return Promise.resolve(Response.json({
        ok: true,
        value: { rootId: bigRoot, detail: { messages: [] }, family: [{ id: bigRoot, updatedAt: 1 }], members: kids.map(id => ({ id })) },
      }))
    }
    const { ids } = JSON.parse(String(init?.body)) as { ids: string[] }
    headChunks.push(ids.length)
    if (failSecond && ids.length < 64) return Promise.reject(new Error('chunk 2 offline'))
    return Promise.resolve(Response.json({
      ok: true,
      value: Object.fromEntries(ids.map(id => [id, { head: head(COST, OWN_READ) }])),
    }))
  })
  const big = await mount(h(makeStatsContext(makeKit(), makeSeat({}).seat), {
    counts: NO_COUNTS, files: NO_FILES, tools: [], locale: 'en', sessionId: bigRoot, cost: COST, costRead: OWN_READ,
  }))
  await flush()
  await flush()
  expect(headChunks).toEqual([64, 2])
  expect(costCellsOf(big.container)[0]).toBe('Fleet?65.0M/—')
  expect(costCellsOf(big.container)[2]).toBe('Subagents × 66?64.0M/—')
  failSecond = false
  await act(async () => { invalidate('heads') })
  await flush()
  await flush()
  expect(headChunks).toEqual([64, 2, 2])
  expect(costCellsOf(big.container)[0]).toBe('Fleet?67.0M/$20.10')
  expect(costCellsOf(big.container)[2]).toBe('Subagents × 66?66.0M/$19.80')
  await big.unmount()
})
