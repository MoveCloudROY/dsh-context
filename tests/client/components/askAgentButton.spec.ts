import { act, createElement as h } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { AgentDockContext, type AgentDockHandle } from '../../../src/client/agentDock'
import { resetAgentHandoff } from '../../../src/client/agentHandoff'
import { AskAgentButton } from '../../../src/client/components/askAgentButton'
import { createContextSettings } from '../../../src/client/settings'
import { requestContextFocus } from '../../../src/client/viewFocus'
import { asClientCtx, TestClientCtx } from '../helpers/harness'
import { click, keydown, makeKit, mount, query } from '../helpers/kit'
import { buttonByText, makeView, projectionsFor, richTimeline, settingsWith } from './contextViewHarness'
import { deferred } from './statsContextHarness'

const { t } = makeKit()

function fixture(agentTools: unknown = 'off', writable = true) {
  const settings = createContextSettings()
  let listener = (): void => {}
  const write = vi.fn<(field: string, value: unknown) => Promise<boolean | void>>(async (_field, value) => {
    agentTools = value
    listener()
    return true
  })
  const detach = settings.attach({
    getSnapshot: () => ({ status: 'ready', writable, value: { agentTools } }),
    subscribe: callback => { listener = callback; return () => {} },
    set: write,
  })
  const create = vi.fn().mockResolvedValue('diagnosis')
  const openSession = vi.fn()
  const openResource = vi.fn()
  const openBundle = vi.fn()
  const ctx = new TestClientCtx({
    services: {
      sessions: { create },
      sidebarRight: { openResource },
      uiWorkspace: { openSession },
      pluginNavigation: { openBundle },
    },
  })
  return { settings, write, detach, ctx, create, openSession, openResource, openBundle }
}

async function renderButton(
  setup: ReturnType<typeof fixture>,
  props: Partial<Parameters<typeof AskAgentButton>[0]> = {},
) {
  const m = await mount(h(AskAgentButton, {
    ctx: asClientCtx(setup.ctx),
    settings: setup.settings,
    t,
    target: () => ({ kind: 'session' as const, sessionId: 'source' }),
    sourceSessionId: 'source',
    label: t('agent.ask'),
    ...props,
  }))
  const trigger = query(m.container, '.lc-agent-trigger')
  const choose = (key: string) => click(buttonByText(m.container, t(key)))
  return { ...m, trigger, choose }
}

const draft = () => JSON.parse(localStorage.getItem('dsh.conversation.diagnosis') ?? '{}').draft as string
const status = (container: ParentNode) => container.querySelector<HTMLElement>('[role=status]')?.textContent

afterEach(() => {
  vi.useRealTimers()
  localStorage.clear()
  resetAgentHandoff()
})

test('waits for a confirmed opt-in, then opens a fresh draft and reflects the new setting', async () => {
  const f = fixture()
  expect(f.settings.agentTools()).toBe('off')
  const { promise, resolve } = deferred<boolean>()
  const enable = f.write.getMockImplementation()!
  f.write.mockImplementationOnce(async (field, value) => {
    await promise
    return enable(field, value)
  })
  const { trigger, choose, container } = await renderButton(f, { preferSidebar: true, className: 'placed', compact: true })
  await click(trigger)
  expect(trigger.getAttribute('aria-controls')).toBe(query(container, '[role=dialog]').id)
  expect(document.activeElement).toBe(buttonByText(container, t('agent.enableAndDraft')))
  expect(query(container, '.lc-agent').classList.contains('placed')).toBe(true)
  await choose('agent.enableAndDraft')
  expect(f.write).toHaveBeenCalledWith('agentTools', 'on')
  expect(f.settings.agentTools()).toBe('off')
  expect(trigger.getAttribute('aria-disabled')).toBe('true')
  await click(trigger)
  expect(f.create).not.toHaveBeenCalled()
  await act(async () => { resolve(true) })
  expect(f.settings.agentTools()).toBe('on')
  expect(f.openResource).toHaveBeenCalledWith('dsh-resource://subagentchat/session/diagnosis', expect.anything())
  expect(draft()).toContain('context_diagnose_session')
  expect(draft()).toContain('sessionId source')
  expect(container.querySelector('[role=dialog]')).toBeNull()
  expect(status(container)).toBeUndefined()
  await click(trigger)
  expect(f.openResource).toHaveBeenCalledTimes(2)
  expect(f.create).toHaveBeenCalledTimes(1)
  expect(status(container)).toBe(t('agent.addedToChat'))
  expect(f.write).toHaveBeenCalledTimes(1)
})

test('dismisses the opt-in, opens settings for read-only users, and offers a summary draft', async () => {
  const f = fixture('invalid', false)
  const { container, trigger, choose } = await renderButton(f)
  expect(f.settings.agentTools()).toBe('off')
  await click(trigger)
  await keydown('Escape', document.activeElement as HTMLElement)
  expect(document.activeElement).toBe(trigger)
  expect(container.querySelector('[role=dialog]')).toBeNull()
  await click(trigger)
  await act(async () => {
    query(container, '[role=dialog]').dispatchEvent(new Event('pointerdown', { bubbles: true }))
  })
  expect(container.querySelector('[role=dialog]')).not.toBeNull()
  await act(async () => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
  expect(container.querySelector('[role=dialog]')).toBeNull()
  await click(trigger)
  await click(trigger)
  expect(container.querySelector('[role=dialog]')).toBeNull()
  await click(trigger)
  await choose('agent.cancel')
  expect(container.querySelector('[role=dialog]')).toBeNull()
  await click(trigger)
  await choose('agent.openSettings')
  expect(f.openBundle).toHaveBeenCalledWith('dsh-context')
  await click(trigger)
  await choose('agent.draftWithoutTools')
  expect(f.write).not.toHaveBeenCalled()
  expect(f.openSession).toHaveBeenCalledExactlyOnceWith('diagnosis')
  expect(draft()).toContain(t('agent.brief.snapshotOnly'))
  expect(draft()).not.toContain('context_diagnose_session')
})

test('reports clipboard fallback and clears feedback after three seconds or on unmount', async () => {
  vi.useFakeTimers()
  const f = fixture('on')
  const writeText = vi.fn().mockResolvedValue(undefined)
  f.ctx.setService('sessions', undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const { container, trigger, unmount } = await renderButton(f)
  await click(trigger)
  expect(writeText).toHaveBeenCalledOnce()
  expect(status(container)).toBe(t('agent.copied'))
  await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
  expect(status(container)).toBeUndefined()
  await click(trigger)
  expect(vi.getTimerCount()).toBe(1)
  await unmount()
  expect(vi.getTimerCount()).toBe(0)
})

test('offers the settings link while the diagnostic namespace is unavailable', async () => {
  const f = fixture()
  f.settings.attach({
    getSnapshot: () => ({ status: 'unavailable', writable: true, value: undefined }),
    subscribe: () => () => {},
    set: f.write,
  })
  const { trigger, choose } = await renderButton(f)
  await click(trigger)
  await choose('agent.openSettings')
  expect(f.openBundle).toHaveBeenCalledWith('dsh-context')
  expect(f.write).not.toHaveBeenCalled()
})

test('reports a rejected settings write, a refused launch, and an unopened draft', async () => {
  const f = fixture()
  f.write.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('Disconnected')).mockResolvedValueOnce(true)
  const { container, trigger, choose } = await renderButton(f)
  for (let i = 0; i < 3; i++) {
    await click(trigger)
    await choose('agent.enableAndDraft')
    expect(status(container)).toBe(t('agent.failed'))
    expect(f.settings.agentTools()).toBe('off')
  }
  expect(f.create).not.toHaveBeenCalled()
  f.create.mockRejectedValueOnce(new Error('Cannot create'))
  await click(trigger)
  await choose('agent.draftWithoutTools')
  expect(status(container)).toBe(t('agent.failed'))
  vi.stubGlobal('localStorage', undefined)
  await click(trigger)
  await choose('agent.draftWithoutTools')
  expect(f.openSession).toHaveBeenCalledOnce()
  expect(status(container)).toBe(t('agent.failed'))
  vi.unstubAllGlobals()
})

test('survives target failure and drops pending UI work when unmounted', async () => {
  const f = fixture('on')
  const bad = await renderButton(f, { target: () => { throw new Error('Target lost') } })
  await click(bad.trigger)
  expect(status(bad.container)).toBe(t('agent.failed'))
  await bad.unmount()
  const { promise, resolve } = deferred<string>()
  f.create.mockReturnValueOnce(promise)
  const launched = await renderButton(f)
  await click(launched.trigger)
  await launched.unmount()
  await act(async () => { resolve('diagnosis') })
  expect(status(launched.container)).toBeUndefined()

  const g = fixture()
  const enabled = deferred<boolean>()
  const enable = g.write.getMockImplementation()!
  g.write.mockImplementationOnce(async (field, value) => {
    await enabled.promise
    return enable(field, value)
  })
  const pending = await renderButton(g)
  await click(pending.trigger)
  await pending.choose('agent.enableAndDraft')
  await pending.unmount()
  await act(async () => { enabled.resolve(true) })
  expect(g.create).not.toHaveBeenCalled()
})

test('launches for the actual selected Context step in either timeline mode', async () => {
  const f = fixture('on')
  const View = makeView(f.ctx, settingsWith({ agentTools: 'on' }))
  const data = richTimeline()
  const m = await mount(h(View, { sessionId: 'ctx-agent', useProjection: projectionsFor(data) }))
  const inspect = async (seq: number, timelineMode: 'total' | 'delta') => {
    await act(async () => { requestContextFocus('ctx-agent', seq, 'step', { timelineMode, overview: false }) })
    const head = query(m.container, '.lc-detail-head')
    const button = buttonByText(head, t('agent.ask'))
    expect(button.title).toBe(t('agent.askStepTip'))
    await click(button)
    return draft()
  }
  const first = await inspect(2, 'delta')
  expect(first).toContain('sessionId ctx-agent · seq 2 · Step 1')
  expect(first).toContain('Cache hit 28.57%')
  expect(first).not.toContain('Token change')
  const second = await inspect(4, 'total')
  expect(second).toContain('sessionId ctx-agent · seq 2 · Step 1')
  expect(second).toContain('sessionId ctx-agent · seq 4 · Step 2')
  expect(second).toContain('Tokens 400 · Token change 70')
  const last = await inspect(6, 'total')
  expect(last).toContain('seq 6 · Step 3')
  expect(last).toContain('Token change 20')
  expect(f.create).toHaveBeenCalledTimes(1)
  expect(f.openResource).toHaveBeenCalledTimes(3)
  await m.unmount()
  const external = await mount(h(View, { sessionId: 'ext:claude:step', useProjection: projectionsFor(data) }))
  await click(query(external.container, '.lc-detail-head .lc-agent-trigger'))
  expect(draft()).toContain('Source claude')
  expect(f.openSession).toHaveBeenCalledOnce()
})

function stubDock(overrides: Partial<AgentDockHandle> = {}): AgentDockHandle {
  return {
    mode: 'primary',
    canDock: true,
    open: false,
    busy: false,
    activeSessionId: null,
    reference: null,
    sessions: [],
    anyRunning: false,
    width: 420,
    toolsBannerDismissed: false,
    slotName: 'dsh-context.insight.agent',
    host: {},
    failed: false,
    toggleDock: vi.fn(),
    openWithBrief: vi.fn().mockResolvedValue({ ok: true, appended: false }),
    adoptSession: vi.fn().mockReturnValue(true),
    openNewSession: vi.fn().mockResolvedValue(true),
    selectSession: vi.fn(),
    closeDock: vi.fn(),
    popOutToMain: vi.fn(),
    setWidth: vi.fn(),
    dismissToolsBanner: vi.fn(),
    clearError: vi.fn(),
    upgradeDraftForTools: vi.fn(),
    handleWorkspaceSelected: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  }
}

test('routes directly to an active primary dock without blocking popover and adopts rejected sidebar sessions in fallback mode', async () => {
  const f = fixture('off')
  const openWithBrief = vi.fn()
    .mockResolvedValueOnce({ ok: true, appended: false })
    .mockResolvedValueOnce({ ok: true, appended: true })
    .mockResolvedValueOnce({ ok: true, appended: false, copied: true })
    .mockResolvedValueOnce({ ok: false, appended: false })
  const primaryDock = stubDock({ mode: 'primary', openWithBrief })
  const primary = await mount(h(AgentDockContext.Provider, { value: primaryDock }, h(AskAgentButton, {
    ctx: asClientCtx(f.ctx),
    settings: f.settings,
    t,
    target: () => ({ kind: 'session' as const, sessionId: 'ext:codex:1' }),
    sourceSessionId: 'ext:codex:1',
    label: t('agent.ask'),
  })))
  const trigger = query(primary.container, '.lc-agent-trigger')
  expect(trigger.getAttribute('aria-haspopup')).toBeNull()
  await click(trigger)
  expect(primary.container.querySelector('[role=dialog]')).toBeNull()
  expect(openWithBrief.mock.calls[0]?.[0].promptWithTools).toContain('context_diagnose_session')
  expect(status(primary.container)).toBeUndefined()
  await click(trigger)
  expect(status(primary.container)).toBe(t('agent.addedToChat'))
  await click(trigger)
  expect(status(primary.container)).toBe(t('agent.copied'))
  await click(trigger)
  expect(status(primary.container)).toBe(t('agent.failed'))
  await primary.unmount()

  const g = fixture('on')
  g.openResource.mockImplementation(() => { throw new Error('Legacy sidebar') })
  const adoptSession = vi.fn()
    .mockReturnValueOnce(true)
    .mockReturnValueOnce(false)
    .mockReturnValueOnce(false)
    .mockReturnValueOnce(false)
  const fallbackDock = stubDock({ mode: 'fallback', open: false, adoptSession })
  const fallback = await mount(h(AgentDockContext.Provider, { value: fallbackDock }, h(AskAgentButton, {
    ctx: asClientCtx(g.ctx),
    settings: g.settings,
    t,
    target: () => ({ kind: 'session' as const, sessionId: 'native-1' }),
    sourceSessionId: 'native-1',
    preferSidebar: true,
    label: t('agent.ask'),
  })))
  await click(query(fallback.container, '.lc-agent-trigger'))
  expect(adoptSession).toHaveBeenCalledWith('diagnosis', { dismissBanner: false })
  expect(g.openSession).not.toHaveBeenCalled()
  expect(status(fallback.container)).toBeUndefined()

  await click(query(fallback.container, '.lc-agent-trigger'))
  expect(g.openSession).toHaveBeenCalledOnce()
  expect(status(fallback.container)).toBeUndefined()

  vi.stubGlobal('localStorage', undefined)
  await click(query(fallback.container, '.lc-agent-trigger'))
  expect(status(fallback.container)).toBe(t('agent.failed'))

  const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('denied'))
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  g.ctx.setService('uiWorkspace', undefined)
  await click(query(fallback.container, '.lc-agent-trigger'))
  expect(status(fallback.container)).toBe(t('agent.copied'))
  adoptSession.mockReturnValueOnce(false)
  await click(query(fallback.container, '.lc-agent-trigger'))
  expect(status(fallback.container)).toBe(t('agent.failed'))

  adoptSession.mockReturnValueOnce(true)
  await click(query(fallback.container, '.lc-agent-trigger'))
  expect(adoptSession).toHaveBeenLastCalledWith('diagnosis', expect.objectContaining({ fallbackPrompt: expect.stringContaining('sessionId native-1') }))
  vi.unstubAllGlobals()
  await fallback.unmount()

  const collapsedFallback = stubDock({
    mode: 'fallback',
    open: false,
    activeSessionId: 'diag-existing',
    openWithBrief: vi.fn().mockResolvedValue({ ok: true, appended: true }),
  })
  const reusedFallback = await mount(h(AgentDockContext.Provider, { value: collapsedFallback }, h(AskAgentButton, {
    ctx: asClientCtx(g.ctx),
    settings: g.settings,
    t,
    target: () => ({ kind: 'session' as const, sessionId: 'native-1' }),
    sourceSessionId: 'native-1',
    preferSidebar: true,
    label: t('agent.ask'),
  })))
  await click(query(reusedFallback.container, '.lc-agent-trigger'))
  expect(collapsedFallback.openWithBrief).toHaveBeenCalledOnce()
  expect(status(reusedFallback.container)).toBe(t('agent.addedToChat'))
  await reusedFallback.unmount()
})
