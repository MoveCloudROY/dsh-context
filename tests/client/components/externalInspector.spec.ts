import { act, createElement as h } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { ExternalInspector, type FleetViewProps } from '../../../src/client/components/externalInspector'
import { makeOverviewCard } from '../../../src/client/components/overviewCard'
import { DICTS } from '../../../src/client/i18n'
import { resetInvalidations } from '../../../src/client/invalidation'
import { takeContextFocusRequest } from '../../../src/client/viewFocus'
import type { ContextViewProps } from '../../../src/client/services'
import {
  overviewBodies, panelPageValue, panelRows, panelSummaryRaw, scopeOf, stubPanelRoutes,
} from '../overview.fixtures'
import { click, flush, makeKit, mount, query, queryAll, text, typeText, until } from '../helpers/kit'
import { makeCtx, openPanel } from './overviewPanelHarness'

const full = { id: 'ext:codex:thread', title: 'Imported thread', cwd: '/work/tree', updatedAt: 1, source: 'codex' as const,
  orchestrator: 'paseo' as const, fidelity: 'full' as const, cotFidelity: 'summary' as const }
const stub = { id: 'ext:paseo:worker', updatedAt: 2, fidelity: 'metadata-only' as const, orchestrator: 'paseo' as const }

afterEach(() => {
  vi.unstubAllGlobals()
  resetInvalidations()
})

test('renders metadata, switches views locally, and handles back without opening a native session', async () => {
  const onBack = vi.fn()
  const onOpenExternal = vi.fn()
  const props = {
    ContextView: (p: ContextViewProps) => h('button', { onClick: p.onOpenFleet }, 'Context ' + p.sessionId),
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
  expect(text(query(view.container, '.lc-ext-scroll'))).toBe('Context ' + full.id)
  const fetch = vi.fn((_route: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { sessionId: string; parts: string[] }
    const value = body.parts[0] === 'cot' ? { version: 1, sessionId: body.sessionId,
      parts: { cot: { cotFidelity: 'summary', findings: [{ seq: 17, kind: 'plan-drift' }] } } } : null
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
  rows[0] = { ...rows[0], ...full, updatedAt: rows[0].updatedAt }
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
    : baseFetch(route, init))
  const open = vi.fn()
  const ctx = makeCtx()
  ctx.setService('uiWorkspace', { openSession: open })
  const { m } = await openPanel(ctx)
  const buttons = () => queryAll(m.container, '.lc-ext-filters button')
  await until(() => buttons().length === 5, 'source list did not land')
  expect(buttons().map(text)).toEqual(['All2', 'DSH1', 'Claude0', 'Codex1', 'Paseo1'])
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
  const scroll = query(m.container, '.lc-ov-pagescroll')
  await act(async () => {
    scroll.scrollTop = 125
    scroll.dispatchEvent(new Event('scroll'))
  })
  await click(cards()[0])
  expect(queryAll(m.container, '.lc-ov-grid')).toHaveLength(0)
  expect(open).not.toHaveBeenCalled()
  await click(query(m.container, '.lc-ext-back'))
  expect(query(m.container, '.lc-ov-pagescroll').scrollTop).toBe(125)
  expect(text(query(m.container, '.lc-ext-filters [aria-pressed=true]'))).toBe('Codex1')
  await click(buttons()[0])
  await typeText(query<HTMLInputElement>(m.container, 'input.lc-ov-search'), '')
  await until(() => cards().length === 2, 'clearing the filter did not restore the grid')
  expect(scopeOf(overviewBodies(calls, 'page').at(-1)!)).not.toHaveProperty('source')
  await m.unmount()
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
  expect(keys).toHaveLength(13)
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
  const summary = {
    ...panelSummaryRaw({ sessions: 3 }),
    sourceCounts: { claude: 2 },
  } as unknown as NonNullable<Parameters<typeof OverviewSources>[0]['summary']>
  const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true, value: {} }))
  vi.stubGlobal('fetch', fetch)
  const m = await mount(h(OverviewSources, { summary, onChange, source: 'all', t: translate }))
  const buttonText = () => queryAll(m.container, 'button').map(text)
  expect(buttonText()).toEqual(['All3', 'DSH0', 'Claude2'])
  await m.update(h(OverviewSources, { summary, onChange, source: 'codex', t: translate }))
  expect(buttonText()).toEqual(['All', 'DSH0', 'Claude2', 'Codex0'])
  await m.update(h(OverviewSources, { summary: null, onChange, source: 'codex', t: translate }))
  expect(buttonText()).toEqual(['All', 'DSH', 'Codex'])
  await click(query(m.container, 'button'))
  expect(onChange).toHaveBeenCalledWith('all')
  await m.unmount()

  let resolve!: (response: Response) => void
  const pending = new Promise<Response>(done => { resolve = done })
  fetch.mockReturnValueOnce(pending)
  const noCounts = { ...summary, sourceCounts: {} }
  const closing = await mount(h(OverviewSources, { summary: noCounts, onChange, source: 'all', t: translate }))
  expect(queryAll(closing.container, 'button')).toHaveLength(0)
  const signal = fetch.mock.calls.at(-1)?.[1]?.signal as AbortSignal
  await closing.unmount()
  expect(signal.aborted).toBe(true)
  resolve(Response.json({ ok: true, value: { sources: [] } }))
  await flush()
})

test('opens cross-harness Fleet members in the inspector and retains native navigation for DSH members', async () => {
  const { makeFleetView } = await import('../../../src/client/components/fleetView')
  const { projectionsFor, richTimeline } = await import('./contextViewHarness')
  const child = {
    ...stub, parentId: full.id, title: 'Paseo child', cwd: '/work/worker', source: 'paseo', cotFidelity: 'none',
  }
  const native = { id: 'native-agent', parentId: full.id, updatedAt: 3 }
  const linked = { id: 'ext:claude:linked', label: 'Fallback Claude', createdAt: 5 }
  const orphan = { id: 'ext:paseo:orphan', name: 'Fallback Paseo' }
  const ids = [child.id, native.id, linked.id, orphan.id, 'ext:codex:unknown', 'plugin-target']
  const delegates = ids.map((to, i) => ({ seq: i + 1, time: 10 + i, to, mode: i === 1 ? 'one-shot' : 'external' }))
  const detail = { messages: [], delegations: delegates, truncated: false }
  vi.stubGlobal('fetch', (route: RequestInfo, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { summary?: boolean; sessionId?: string; batch?: { ids: string[] } }
    let value: unknown = null
    if (String(route).endsWith('/fleet')) {
      if (body.batch !== undefined) value = { rows: {}, missing: body.batch.ids, total: body.batch.ids.length }
      else if (body.summary === true) {
        value = {
          rootId: full.id, detail, familySize: ids.length + 1, counts: {},
          family: [full, child, native, { id: '' }, null],
          members: [{ id: full.id }, { id: child.id }, linked, orphan],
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
    sessionId: full.id, externalRow: full, onOpenExternal: openExternal, useProjection: projectionsFor(richTimeline()),
  }))
  await until(() => queryAll(m.container, '.lc-agent-card').length === 5, 'family graph did not land')
  expect(text(query(m.container, '[data-agent="ext:paseo:worker"]'))).toContain('Paseo child')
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
    { id: linked.id, title: linked.label, updatedAt: 5 },
    { id: orphan.id, title: orphan.name, updatedAt: 0, fidelity: 'metadata-only' },
    { id: 'ext:codex:unknown', updatedAt: 0 },
  ])
  expect(openSession).toHaveBeenCalledTimes(1)
  await click(query(m.container, '[data-task="ext:paseo:worker"] .lc-pulse-work-focus'))
  await click(query(m.container, '[data-task="ext:paseo:worker"] .lc-pulse-work-actions button'))
  expect(openExternal).toHaveBeenLastCalledWith(child)
  const openResource = vi.fn()
  ctx.setService('sidebarRight', { openResource })
  await m.update(h(Fleet, { sessionId: full.id, externalRow: full, useProjection: projectionsFor(richTimeline()) }))
  const actions = queryAll(m.container, '[data-task="ext:paseo:worker"] .lc-pulse-work-actions button')
  expect(actions).toHaveLength(2)
  for (const action of actions) await click(action)
  expect(openResource).not.toHaveBeenCalled()
  expect(openSession).toHaveBeenCalledTimes(1)
  expect(localStorage.getItem('dsh.conversation.ext:paseo:worker')).toBeNull()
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
