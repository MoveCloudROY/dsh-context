import { act, createElement as h, type ReactElement, type ReactNode } from 'react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  AgentDockContext, clampDockWidth, DEFAULT_DOCK_WIDTH, DOCK_WIDTH_KEY, IDLE_RELEASE_MS,
  MAX_DOCK_SESSIONS, MAX_DOCK_WIDTH, MIN_DOCK_WIDTH, useAgentDockController, type AgentDockHandle,
} from '../../../src/client/agentDock'
import { resetAgentHandoff } from '../../../src/client/agentHandoff'
import { AgentDockPanel, AgentDockToggleButton } from '../../../src/client/components/agentDock'
import { makeAnalysisView } from '../../../src/client/components/analysisView'
import {
  ANALYSIS_AGENT_CHAT_SLOT, canEmbedAgentChat, EmbeddedAgentConversationSlot,
  FixedChatConversationView, INSIGHT_AGENT_CHAT_SLOT, type EmbeddedAgentHostProps,
} from '../../../src/client/components/embeddedAgentChat'
import { makeOverviewPanel } from '../../../src/client/components/overviewPanel'
import { disposeRetention } from '../../../src/client/retention'
import { resetInvalidations } from '../../../src/client/invalidation'
import { createContextSettings } from '../../../src/client/settings'
import { asClientCtx, TestClientCtx } from '../helpers/harness'
import { click, flush, keydown, makeKit, mount, query, settle } from '../helpers/kit'
import { panelPageValue, panelRows, stubPanelRoutes } from '../overview.fixtures'
import { buttonByText } from './contextViewHarness'
import { deferred } from './statsContextHarness'

const kit = makeKit()
const { t } = kit

interface FakeSessionRow {
  id: string
  title?: string
  displayTitle?: string
  running?: boolean
  blank?: boolean
}

function makeDockEnv(options: {
  agentTools?: 'on' | 'off'
  writable?: boolean
  sidebarAcceptsRoot?: boolean
  createImpl?: (target?: unknown) => Promise<string>
} = {}) {
  let agentTools: unknown = options.agentTools ?? 'off'
  const writable = options.writable ?? true
  let settingsListener = (): void => {}
  const settingsWrite = vi.fn(async (_field: string, value: unknown) => {
    agentTools = value
    settingsListener()
    return true
  })
  const settings = createContextSettings()
  settings.attach({
    getSnapshot: () => ({ status: 'ready', writable, value: { agentTools } }),
    subscribe: (listener) => { settingsListener = listener; return () => {} },
    set: settingsWrite,
  })

  let counter = 0
  const byId: Record<string, FakeSessionRow> = {}
  const listListeners = new Set<() => void>()
  const emitList = (): void => { for (const fn of listListeners) fn() }
  const retained = new Map<string, { release: ReturnType<typeof vi.fn>; released: boolean }>()
  const insertQuote = vi.fn<(...args: unknown[]) => boolean>(() => true)
  const focus = vi.fn()
  const create = vi.fn(async (target?: unknown) => {
    const id = options.createImpl ? await options.createImpl(target) : `diag-${++counter}`
    byId[id] = { id, displayTitle: `Diag ${counter}`, running: false, blank: true }
    emitList()
    return id
  })
  const retain = vi.fn((sessionId: string) => {
    const record = {
      released: false,
      release: vi.fn(() => { record.released = true }),
    }
    retained.set(sessionId, record)
    return { sessionId, release: record.release }
  })
  const openSession = vi.fn()
  const openBundle = vi.fn()
  const openResource = vi.fn(() => {
    if (options.sidebarAcceptsRoot !== true) throw new Error('Root chat unsupported')
  })

  const ctx = new TestClientCtx({
    services: {
      sessions: {
        create,
        retain,
        scope: (id: string) => (retained.has(id) && !retained.get(id)!.released ? { sessionId: id } : undefined),
        binding: (id: string) => (retained.has(id) && !retained.get(id)!.released ? { sessionId: id } : undefined),
        list: {
          getSnapshot: () => ({ phase: 'ready', byId: { ...byId } }),
          subscribe: (listener: () => void) => {
            listListeners.add(listener)
            return () => { listListeners.delete(listener) }
          },
        },
      },
      conversation: {
        input: {
          for: () => ({ insertQuote, focus }),
          requestDraftInitialization: () => 'applied',
        },
      },
      sidebarRight: { openResource },
      uiWorkspace: { openSession },
      pluginNavigation: { openBundle },
    },
  })

  let lastWorkspaceHandler: ((workspaceId: string, adopt: (sessionId: string) => void) => Promise<void>) | undefined
  const host: EmbeddedAgentHostProps = {
    SessionProvider: ({ session, children }: { session: unknown; children?: ReactNode }) => (
      h('div', { 'data-session-provider': (session as { sessionId?: string })?.sessionId ?? '' }, children)
    ),
    renderSlot: (name: string, ownerProps?: Record<string, unknown>) => {
      lastWorkspaceHandler = ownerProps?.onWorkspaceSelected as typeof lastWorkspaceHandler
      return h('div', { 'data-embedded-slot': name }, `slot:${name}`)
    },
  }

  return {
    ctx, settings, settingsWrite, host, byId, emitList, retained,
    create, retain, insertQuote, focus, openSession, openBundle, openResource,
    getWorkspaceHandler: () => lastWorkspaceHandler,
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  localStorage.clear()
  disposeRetention()
  resetAgentHandoff()
  resetInvalidations()
})

describe('embeddedAgentChat', () => {
  test('feature-detects SessionProvider, renderSlot, and sessions.retain', () => {
    const env = makeDockEnv()
    expect(canEmbedAgentChat(asClientCtx(env.ctx), env.host)).toBe(true)
    expect(canEmbedAgentChat(asClientCtx(env.ctx), {})).toBe(false)
    expect(canEmbedAgentChat(asClientCtx(new TestClientCtx()), env.host)).toBe(false)
    const throwing = { get() { throw new Error('disposed') } } as never
    expect(canEmbedAgentChat(throwing, env.host)).toBe(false)
  })

  test('FixedChatConversationView renders conversation.session with fixed chat view', () => {
    const renderSlot = vi.fn((name: string, owner?: Record<string, unknown>) => h('span', null, `${name}:${owner?.view}`))
    expect(FixedChatConversationView({})).toBeNull()
    const el = FixedChatConversationView({ renderSlot })
    expect(el).not.toBeNull()
    expect(renderSlot).toHaveBeenCalledWith('conversation.session', { view: 'chat' })
  })

  test('EmbeddedAgentConversationSlot computes phases and forwards onWorkspaceSelected', async () => {
    const renderFactorySlot = vi.fn((_name: string, input: Record<string, unknown>, opts?: { slots?: Record<string, unknown> }) => (
      h('div', { 'data-phase': String(input.phase), 'data-hero': String(input.hero), 'data-has-ws': String(typeof input.onWorkspaceSelected === 'function') },
        opts?.slots?.views === FixedChatConversationView ? 'fixed' : 'other')
    ))
    const onWorkspaceSelected = vi.fn(async () => {})

    const missingFactory = await mount(h(EmbeddedAgentConversationSlot, { sessionId: 's1' }))
    expect(missingFactory.container.textContent).toBe('')
    await missingFactory.unmount()

    const settling = await mount(h(EmbeddedAgentConversationSlot, {
      sessionId: 's1',
      useSession: (sel: (v: unknown) => unknown) => sel({ blank: true, awaitingFirstTurn: true, running: false, openState: 'loading' }),
      useConversation: (sel: (v: unknown) => unknown) => sel({ activeTargets: new Set() }),
      useSessions: (sel: (v: unknown) => unknown) => sel({ byId: { s1: { blank: false } } }),
      renderFactorySlot,
      onWorkspaceSelected,
    }))
    expect(query(settling.container, '[data-phase]').getAttribute('data-phase')).toBe('settling')
    expect(query(settling.container, '[data-phase]').getAttribute('data-has-ws')).toBe('true')
    expect(settling.container.textContent).toBe('fixed')
    await settling.unmount()

    const hero = await mount(h(EmbeddedAgentConversationSlot, {
      sessionId: 's2',
      useSession: (sel: (v: unknown) => unknown) => sel({ blank: true, awaitingFirstTurn: true, running: false, openState: 'open' }),
      useConversation: (sel: (v: unknown) => unknown) => sel({ activeTargets: new Set() }),
      useSessions: (sel: (v: unknown) => unknown) => sel({ byId: { s2: { blank: true } } }),
      renderFactorySlot,
    }))
    expect(query(hero.container, '[data-phase]').getAttribute('data-phase')).toBe('hero')
    expect(query(hero.container, '[data-phase]').getAttribute('data-hero')).toBe('true')
    expect(query(hero.container, '[data-phase]').getAttribute('data-has-ws')).toBe('false')
    await hero.unmount()

    const engaging = await mount(h(EmbeddedAgentConversationSlot, {
      sessionId: 's3',
      useSession: (sel: (v: unknown) => unknown) => sel({ blank: true, awaitingFirstTurn: true, promptAttempted: true, running: false, openState: 'open' }),
      useConversation: (sel: (v: unknown) => unknown) => sel({ activeTargets: new Set() }),
      useSessions: (sel: (v: unknown) => unknown) => sel({ byId: {} }),
      renderFactorySlot,
    }))
    expect(query(engaging.container, '[data-phase]').getAttribute('data-phase')).toBe('active')
    await engaging.unmount()

    const active = await mount(h(EmbeddedAgentConversationSlot, {
      sessionId: 's4',
      useSession: (sel: (v: unknown) => unknown) => sel({ blank: true, awaitingFirstTurn: true, running: true }),
      useConversation: (sel: (v: unknown) => unknown) => sel({ activeTargets: new Set(['t1']) }),
      useSessions: (sel: (v: unknown) => unknown) => sel({ byId: {} }),
      renderFactorySlot,
    }))
    expect(query(active.container, '[data-phase]').getAttribute('data-phase')).toBe('active')
    await active.unmount()

    const fallbackShape = await mount(h(EmbeddedAgentConversationSlot, {
      useSession: (sel: (v: unknown) => unknown) => sel({ blank: false, awaitingFirstTurn: false, running: false }),
      useConversation: (sel: (v: unknown) => unknown) => sel(null),
      useSessions: (sel: (v: unknown) => unknown) => sel({ byId: {} }),
      renderFactorySlot,
    }))
    expect(query(fallbackShape.container, '[data-phase]').getAttribute('data-phase')).toBe('active')
    await fallbackShape.unmount()

    const blankBySummary = await mount(h(EmbeddedAgentConversationSlot, {
      sessionId: 's5',
      useSession: (sel: (v: unknown) => unknown) => sel({ blank: true, awaitingFirstTurn: true, running: false, openState: 'loading' }),
      useConversation: (sel: (v: unknown) => unknown) => sel({ activeTargets: new Set() }),
      useSessions: (sel: (v: unknown) => unknown) => sel({ byId: { s5: { blank: true } } }),
      renderFactorySlot,
    }))
    expect(query(blankBySummary.container, '[data-phase]').getAttribute('data-phase')).toBe('hero')
    await blankBySummary.unmount()
  })
})

describe('AgentDock controller and panel', () => {
  test('clamps widths and handles malformed or unavailable width storage', () => {
    expect(clampDockWidth(100)).toBe(MIN_DOCK_WIDTH)
    expect(clampDockWidth(999)).toBe(MAX_DOCK_WIDTH)
    expect(clampDockWidth(455.6)).toBe(456)
    expect(clampDockWidth(Number.NaN)).toBe(DEFAULT_DOCK_WIDTH)
  })

  test('manages full dock lifecycle: toggle, reuse+append, session switcher, tools banner, resize, pop-out, and idle release', async () => {
    vi.useFakeTimers()
    localStorage.setItem(DOCK_WIDTH_KEY, '480')
    const env = makeDockEnv({ agentTools: 'off', writable: true })
    let handle!: AgentDockHandle
    const onQuote = vi.fn()

    function Harness(): ReactElement {
      handle = useAgentDockController(asClientCtx(env.ctx), {
        mode: 'primary',
        slotName: INSIGHT_AGENT_CHAT_SLOT,
        host: env.host,
      })
      return h(AgentDockContext.Provider, { value: handle },
        h(AgentDockToggleButton, { dock: handle, t, className: 'extra' }),
        h(AgentDockPanel, { dock: handle, ctx: asClientCtx(env.ctx), settings: env.settings, t, onQuoteCurrent: onQuote }),
      )
    }

    const m = await mount(h(Harness))
    expect(handle.width).toBe(480)
    expect(m.container.querySelector('.lc-agent-dock')).toBeNull()
    expect(env.create).not.toHaveBeenCalled()

    await act(async () => {
      await handle.openWithBrief({
        prompt: 'Snapshot brief 1',
        promptWithTools: 'Tool-enabled brief 1',
        sourceSessionId: 's1',
      })
    })
    expect(handle.open).toBe(true)
    expect(handle.activeSessionId).toBe('diag-1')
    expect(query(m.container, '[data-embedded-slot]').getAttribute('data-embedded-slot')).toBe(INSIGHT_AGENT_CHAT_SLOT)
    expect(query(m.container, '.lc-agent-dock-banner')).not.toBeNull()

    const enableGate = deferred<boolean>()
    const defaultWrite = env.settingsWrite.getMockImplementation()!
    env.settingsWrite.mockResolvedValueOnce(false)
    const enableBtn = buttonByText(m.container, t('agent.dock.enableTools'))
    await click(enableBtn)
    expect(query(m.container, '.lc-agent-dock-banner')).not.toBeNull()
    env.settingsWrite.mockImplementationOnce(async (field, value) => {
      await enableGate.promise
      return defaultWrite(field, value)
    })
    await click(enableBtn)
    await click(enableBtn)
    expect(env.settingsWrite).toHaveBeenCalledTimes(2)
    await act(async () => { enableGate.resolve(true) })
    expect(m.container.querySelector('.lc-agent-dock-banner')).toBeNull()
    expect(JSON.parse(localStorage.getItem('dsh.conversation.diag-1') ?? '{}').draft).toBe('Tool-enabled brief 1')

    await act(async () => {
      const outcome = await handle.openWithBrief({
        prompt: 'Brief 2',
        quoteSummary: { label: 'Finding', title: 'Loop', body: 'Repeated' },
        sourceSessionId: 's1',
      })
      expect(outcome).toEqual({ ok: true, appended: true })
    })
    expect(env.create).toHaveBeenCalledTimes(1)
    expect(env.insertQuote).toHaveBeenCalledOnce()

    env.insertQuote.mockReturnValueOnce(false)
    env.ctx.setService('conversation', { input: { for: () => ({ insertQuote: () => false }) } })
    await act(async () => {
      expect(await handle.openWithBrief({ prompt: 'Locked composer' })).toEqual({ ok: false, appended: false })
    })
    env.ctx.setService('conversation', {
      input: {
        for: () => ({ insertQuote: env.insertQuote, focus: env.focus }),
        requestDraftInitialization: () => 'applied',
      },
    })

    await click(query(m.container, '.lc-agent-dock-quote'))
    expect(onQuote).toHaveBeenCalledOnce()

    const handleEl = query(m.container, '.lc-agent-dock-handle')
    await act(async () => {
      handleEl.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 2, clientX: 500 }))
      handleEl.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 500 }))
      window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 460 }))
      window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
    })
    expect(handle.width).toBe(520)
    expect(localStorage.getItem(DOCK_WIDTH_KEY)).toBe('520')
    await act(async () => { handleEl.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(handle.width).toBe(DEFAULT_DOCK_WIDTH)
    await keydown('ArrowLeft', handleEl)
    expect(handle.width).toBe(DEFAULT_DOCK_WIDTH + 24)
    await keydown('ArrowRight', handleEl)
    expect(handle.width).toBe(DEFAULT_DOCK_WIDTH)
    await keydown('Enter', handleEl)
    expect(handle.width).toBe(DEFAULT_DOCK_WIDTH)

    await click(query(m.container, `.lc-agent-dock-icon[aria-label="${t('agent.dock.newChat')}"]`))
    expect(handle.activeSessionId).toBe('diag-2')
    expect(env.retained.get('diag-1')!.released).toBe(true)

    await click(query(m.container, '.lc-agent-dock-select'))
    expect(query(m.container, '[role=menu]')).not.toBeNull()
    await act(async () => { query(m.container, '[role=menu]').dispatchEvent(new Event('pointerdown', { bubbles: true })) })
    expect(m.container.querySelector('[role=menu]')).not.toBeNull()
    await keydown('Escape', document.activeElement as HTMLElement)
    expect(m.container.querySelector('[role=menu]')).toBeNull()

    await click(query(m.container, '.lc-agent-dock-select'))
    await act(async () => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
    expect(m.container.querySelector('[role=menu]')).toBeNull()

    await click(query(m.container, '.lc-agent-dock-select'))
    expect(query(m.container, '[role=menu]')).not.toBeNull()
    await act(async () => { handle.closeDock() })
    await act(async () => { handle.toggleDock() })
    expect(m.container.querySelector('[role=menu]')).toBeNull()

    env.byId['diag-1'].running = true
    env.byId['diag-1'].title = 'Investigating loop'
    env.byId['diag-2'].displayTitle = ''
    await act(async () => { env.emitList() })
    await click(query(m.container, '.lc-agent-dock-select'))
    expect(query(m.container, '[role=menu]').textContent).toContain(t('agent.dock.untitled'))
    await click(buttonByText(m.container, 'Investigating loop'))
    expect(handle.activeSessionId).toBe('diag-1')

    await click(query(m.container, `.lc-agent-dock-icon[aria-label="${t('agent.dock.close')}"]`))
    expect(handle.open).toBe(false)
    await click(query(m.container, '.lc-agent-dock-toggle'))
    expect(handle.open).toBe(true)
    await click(query(m.container, '.lc-agent-dock-toggle'))
    expect(handle.open).toBe(false)
    expect(query(m.container, '.lc-agent-dock-toggle .lc-agent-dock-dot')).not.toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(IDLE_RELEASE_MS + 1000) })
    expect(env.retained.get('diag-1')!.released).toBe(false)

    env.byId['diag-1'].running = false
    await act(async () => { env.emitList() })
    await act(async () => { await vi.advanceTimersByTimeAsync(IDLE_RELEASE_MS) })
    expect(env.retained.get('diag-1')!.released).toBe(true)

    await click(query(m.container, '.lc-agent-dock-toggle'))
    expect(handle.open).toBe(true)
    expect(handle.activeSessionId).toBe('diag-1')
    expect(env.retained.get('diag-1')!.released).toBe(false)

    await click(query(m.container, '.lc-agent-dock-select'))
    await click(buttonByText(query(m.container, '[role=menu]'), t('agent.dock.newChat')))
    expect(handle.activeSessionId).toBe('diag-3')

    delete env.byId['diag-2']
    await act(async () => { env.emitList() })
    await act(async () => { handle.selectSession('diag-2') })
    expect(handle.sessions.some(item => item.id === 'diag-2')).toBe(false)

    await click(query(m.container, `.lc-agent-dock-icon[aria-label="${t('agent.dock.popOut')}"]`))
    expect(env.openSession).toHaveBeenCalledWith('diag-3')
    expect(handle.open).toBe(false)
    expect(env.retained.get('diag-3')!.released).toBe(true)

    await m.unmount()
  })

  test('handles workspace selection atomically, read-only banner, dismissal, error states, and unmount cleanup', async () => {
    localStorage.setItem(DOCK_WIDTH_KEY, 'not-a-number')
    const env = makeDockEnv({ agentTools: 'off', writable: false })
    let handle!: AgentDockHandle

    function Harness(): ReactElement {
      handle = useAgentDockController(asClientCtx(env.ctx), {
        mode: 'primary',
        slotName: INSIGHT_AGENT_CHAT_SLOT,
        host: env.host,
      })
      return h(AgentDockPanel, { dock: handle, ctx: asClientCtx(env.ctx), settings: env.settings, t })
    }

    const m = await mount(h(Harness))
    expect(handle.width).toBe(DEFAULT_DOCK_WIDTH)
    handle.popOutToMain()
    expect(env.openSession).not.toHaveBeenCalled()

    const firstOpen = deferred<string>()
    env.create.mockImplementationOnce(async () => firstOpen.promise)
    await act(async () => { handle.toggleDock() })
    expect(handle.open).toBe(true)
    expect(handle.busy).toBe(true)
    expect(query(m.container, '.lc-agent-dock-select-label').textContent).toBe(t('agent.dock.untitled'))
    expect(query(m.container, '.lc-agent-dock-status').textContent).toBe(t('agent.dock.starting'))
    await act(async () => {
      env.byId['diag-init'] = { id: 'diag-init', displayTitle: 'Diag init', running: false, blank: true }
      firstOpen.resolve('diag-init')
    })
    expect(handle.activeSessionId).toBe('diag-init')

    await act(async () => {
      handle.upgradeDraftForTools()
      handle.adoptSession('diag-adopted', { fallbackPrompt: 'Adopted draft', dismissBanner: true })
    })
    expect(handle.toolsBannerDismissed).toBe(true)
    expect(JSON.parse(localStorage.getItem('dsh.conversation.diag-adopted') ?? '{}').draft).toBe('Adopted draft')

    delete env.byId['diag-adopted']
    await act(async () => {
      await handle.openWithBrief({ prompt: 'Snap', promptWithTools: 'WithTools' })
    })
    const seededId = handle.activeSessionId!
    const onWs = env.getWorkspaceHandler()!
    const adoptOrder: string[] = []
    await act(async () => {
      await onWs('ws-2', (newId) => {
        adoptOrder.push(newId)
        expect(env.retained.get(seededId)!.released).toBe(false)
        expect(env.retained.get(newId)!.released).toBe(false)
      })
    })
    expect(adoptOrder).toEqual(['diag-2'])
    expect(env.retained.get(seededId)!.released).toBe(true)
    expect(handle.activeSessionId).toBe('diag-2')
    localStorage.setItem('dsh.conversation.diag-2', JSON.stringify({ draft: 'User edited', view: 'chat' }))
    await act(async () => { handle.upgradeDraftForTools() })
    expect(JSON.parse(localStorage.getItem('dsh.conversation.diag-2') ?? '{}').draft).toBe('User edited')
    await act(async () => { await onWs('ws-plain', () => {}) })
    expect(handle.activeSessionId).toBe('diag-3')

    await act(async () => {
      await expect(onWs('ws-bad', () => { throw new Error('adopt failed') })).rejects.toThrow('adopt failed')
    })
    expect(env.retained.get('diag-4')!.released).toBe(true)

    env.retain.mockReturnValueOnce(null as never)
    await act(async () => {
      await expect(onWs('ws-noretain', () => {})).rejects.toThrow('session retain failed')
    })

    env.create.mockRejectedValueOnce(new Error('ws create failed'))
    await act(async () => {
      await expect(onWs('ws-fail', () => {})).rejects.toThrow('ws create failed')
    })

    env.create.mockRejectedValueOnce({ code: 'unknown' })
    await act(async () => {
      await expect(onWs('ws-empty-msg', () => {})).rejects.toThrow('session create failed')
    })

    env.create.mockRejectedValueOnce(new Error('boom'))
    await act(async () => { expect(await handle.openNewSession()).toBe(false) })
    expect(query(m.container, '[role=alert]')).not.toBeNull()
    await click(query(m.container, '[role=alert] button'))
    expect(m.container.querySelector('[role=alert]')).toBeNull()

    env.retain.mockReturnValueOnce(null as never)
    await act(async () => { expect(await handle.openNewSession()).toBe(false) })
    env.retain.mockReturnValueOnce(null as never)
    await act(async () => { expect(handle.adoptSession('diag-x')).toBe(false) })

    await act(async () => { handle.closeDock() })
    env.create.mockRejectedValueOnce(new Error('reopen failed'))
    await act(async () => { expect(await handle.openNewSession()).toBe(false) })

    await act(async () => { disposeRetention() })
    expect(env.retained.get('diag-3')!.released).toBe(true)
    env.retain.mockReturnValueOnce(null as never)
    await act(async () => { handle.selectSession('diag-3') })
    env.retain.mockReturnValueOnce(null as never)
    await act(async () => { expect((await handle.openWithBrief({ prompt: 'Fallback create' })).appended).toBe(false) })
    env.ctx.setService('uiWorkspace', undefined)
    await act(async () => { handle.popOutToMain() })
    expect(handle.open).toBe(true)
    env.ctx.setService('uiWorkspace', { openSession: env.openSession })
    await act(async () => { handle.popOutToMain() })
    await act(async () => { handle.popOutToMain() })
    expect(env.openSession).toHaveBeenCalledWith(handle.activeSessionId)

    const copyGate = deferred<void>()
    vi.stubGlobal('navigator', { clipboard: { writeText: () => copyGate.promise } })
    env.ctx.setService('sessions', {
      retain: env.retain,
      list: { getSnapshot: () => ({ phase: 'ready', byId: {} }), subscribe: () => () => {} },
    })
    let copyPromise!: Promise<unknown>
    await act(async () => { copyPromise = handle.openWithBrief({ prompt: 'Late copy' }) })
    await act(async () => { handle.closeDock() })
    copyGate.resolve(undefined)
    expect(await copyPromise).toEqual({ ok: false, appended: false })

    env.ctx.setService('sessions', { create: env.create, retain: env.retain, list: { getSnapshot: () => ({ phase: 'ready', byId: env.byId }), subscribe: () => () => {} } })
    const wsGate = deferred<string>()
    env.create.mockImplementationOnce(async () => wsGate.promise)
    let wsPromise!: Promise<void>
    await act(async () => { wsPromise = handle.handleWorkspaceSelected('ws-late', () => {}) })
    delete env.byId[handle.activeSessionId!]
    const briefGate = deferred<string>()
    env.create.mockImplementationOnce(async () => briefGate.promise)
    let briefPromise!: Promise<unknown>
    await act(async () => { briefPromise = handle.openWithBrief({ prompt: 'Late brief' }) })
    const newGate = deferred<string>()
    env.create.mockImplementationOnce(async () => newGate.promise)
    let newPromise!: Promise<boolean>
    await act(async () => { newPromise = handle.openNewSession() })
    await m.unmount()
    wsGate.resolve('late-ws')
    briefGate.resolve('late-brief')
    newGate.resolve('late-session')
    await wsPromise
    expect(await briefPromise).toEqual({ ok: false, appended: false })
    expect(await newPromise).toBe(false)

    const roEnv = makeDockEnv({ agentTools: 'off', writable: false })
    let roHandle!: AgentDockHandle
    function RoHarness(): ReactElement {
      roHandle = useAgentDockController(asClientCtx(roEnv.ctx), {
        mode: 'primary',
        slotName: INSIGHT_AGENT_CHAT_SLOT,
        host: roEnv.host,
      })
      return h(AgentDockPanel, { dock: roHandle, ctx: asClientCtx(roEnv.ctx), settings: roEnv.settings, t })
    }
    const ro = await mount(h(RoHarness))
    await act(async () => { await roHandle.openNewSession() })
    await click(buttonByText(ro.container, t('agent.openSettings')))
    expect(roEnv.openBundle).toHaveBeenCalledWith('dsh-context')
    await click(query(ro.container, `.lc-agent-dock-banner .lc-agent-dock-icon`))
    expect(ro.container.querySelector('.lc-agent-dock-banner')).toBeNull()
    await ro.unmount()
  })

  test('handles storage-less fallback, clipboard fallback, bounded session cap, and non-embeddable no-ops', async () => {
    vi.stubGlobal('localStorage', undefined)
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('navigator', { clipboard: { writeText } })

    const bareCtx = new TestClientCtx()
    let disabledHandle!: AgentDockHandle
    function BareHarness(): ReactElement {
      disabledHandle = useAgentDockController(asClientCtx(bareCtx), {
        mode: 'primary',
        slotName: INSIGHT_AGENT_CHAT_SLOT,
        host: {},
      })
      return h('div', null,
        h(AgentDockToggleButton, { dock: disabledHandle, t }),
        h(AgentDockPanel, { dock: disabledHandle, ctx: asClientCtx(bareCtx), settings: createContextSettings(), t }),
      )
    }
    const bare = await mount(h(BareHarness))
    expect(bare.container.textContent).toBe('')
    disabledHandle.toggleDock()
    disabledHandle.selectSession('s1')
    expect(disabledHandle.adoptSession('s1')).toBe(false)
    expect(await disabledHandle.openNewSession()).toBe(false)
    expect(await disabledHandle.openWithBrief({ prompt: 'Hi' })).toEqual({ ok: false, appended: false })
    await bare.unmount()

    const env = makeDockEnv({ agentTools: 'on' })
    let handle!: AgentDockHandle
    function Harness(): ReactElement {
      handle = useAgentDockController(asClientCtx(env.ctx), {
        mode: 'primary',
        slotName: INSIGHT_AGENT_CHAT_SLOT,
        host: env.host,
      })
      return h(AgentDockPanel, { dock: handle, ctx: asClientCtx(env.ctx), settings: env.settings, t })
    }
    const m = await mount(h(Harness))

    env.ctx.setService('sessions', { retain: env.retain })
    let copied!: Awaited<ReturnType<AgentDockHandle['openWithBrief']>>
    await act(async () => { copied = await handle.openWithBrief({ prompt: 'Clipboard brief' }) })
    expect(copied).toEqual({ ok: true, appended: false, copied: true })
    expect(writeText).toHaveBeenCalledWith('Clipboard brief')

    writeText.mockRejectedValueOnce(new Error('Clipboard denied'))
    await act(async () => { expect(await handle.openWithBrief({ prompt: 'Denied' })).toEqual({ ok: false, appended: false }) })

    const failing = makeDockEnv({ agentTools: 'on' })
    failing.create.mockRejectedValueOnce(new Error('fail'))
    failing.retain.mockReturnValueOnce(null as never)
    await m.unmount()

    let handle2!: AgentDockHandle
    function Harness2(): ReactElement {
      handle2 = useAgentDockController(asClientCtx(failing.ctx), {
        mode: 'primary',
        slotName: INSIGHT_AGENT_CHAT_SLOT,
        host: failing.host,
      })
      return h(AgentDockPanel, { dock: handle2, ctx: asClientCtx(failing.ctx), settings: failing.settings, t })
    }
    const m2 = await mount(h(Harness2))
    await act(async () => { expect(await handle2.openWithBrief({ prompt: 'Err' })).toEqual({ ok: false, appended: false }) })
    await act(async () => { expect(await handle2.openWithBrief({ prompt: 'NoRetain' })).toEqual({ ok: false, appended: false }) })

    failing.insertQuote.mockReturnValueOnce(false)
    let bound = false
    const postMountInsert = vi.fn(() => true)
    failing.ctx.setService('conversation', {
      input: {
        for: () => ({ insertQuote: bound ? postMountInsert : () => false }),
      },
    })
    await act(async () => { expect((await handle2.openWithBrief({ prompt: 'Seed' })).ok).toBe(true) })
    await act(async () => { handle2.closeDock() })
    bound = false
    await act(async () => { expect((await handle2.openWithBrief({ prompt: 'AppendRetry' })).appended).toBe(true) })
    bound = true
    await act(async () => { handle2.closeDock() })
    await act(async () => {
      failing.ctx.setService('sessions', {
        create: failing.create,
        retain: failing.retain,
        scope: () => ({ sessionId: 'diag-1' }),
        list: {
          getSnapshot: () => ({ phase: 'ready', byId: { 'diag-1': { id: 'diag-1' } } }),
          subscribe: () => undefined,
        },
      })
      handle2.selectSession('diag-1')
    })

    const noList = makeDockEnv({ agentTools: 'on' })
    noList.ctx.setService('sessions', {
      create: noList.create,
      retain: noList.retain,
      list: { getSnapshot: () => { throw new Error('broken') }, subscribe: () => { throw new Error('broken') } },
    })
    let handle3!: AgentDockHandle
    function Harness3(): ReactElement {
      handle3 = useAgentDockController(asClientCtx(noList.ctx), {
        mode: 'primary',
        slotName: INSIGHT_AGENT_CHAT_SLOT,
        host: noList.host,
      })
      return h(AgentDockPanel, { dock: handle3, ctx: asClientCtx(noList.ctx), settings: noList.settings, t })
    }
    const m3 = await mount(h(Harness3))
    await act(async () => { await handle3.openNewSession() })
    await m3.unmount()

    const noSub = makeDockEnv({ agentTools: 'on' })
    noSub.ctx.setService('sessions', { create: noSub.create, retain: noSub.retain, list: {} })
    let handle4!: AgentDockHandle
    function Harness4(): ReactElement {
      handle4 = useAgentDockController(asClientCtx(noSub.ctx), {
        mode: 'primary',
        slotName: INSIGHT_AGENT_CHAT_SLOT,
        host: noSub.host,
      })
      return h(AgentDockPanel, { dock: handle4, ctx: asClientCtx(noSub.ctx), settings: noSub.settings, t })
    }
    const m4 = await mount(h(Harness4))
    await act(async () => { await handle4.openNewSession() })
    await m4.unmount()

    for (let i = 0; i < MAX_DOCK_SESSIONS + 3; i++) {
      await act(async () => { await handle2.openNewSession() })
    }
    expect(handle2.sessions.length).toBe(MAX_DOCK_SESSIONS)
    await m2.unmount()
  })

  test('OverviewPanel persists the right Agent dock across Overview and ExternalInspector and supports Quote view', async () => {
    const extRow = {
      ...panelRows()[0],
      id: 'ext:codex:session-1',
      title: 'External Codex run',
      cwd: '/repo',
      fidelity: 'full' as const,
      cotFidelity: 'summary' as const,
    }
    stubPanelRoutes({
      page: (body) => panelPageValue(body, [extRow]),
    })
    const env = makeDockEnv({ agentTools: 'off', writable: true })
    const Panel = makeOverviewPanel(asClientCtx(env.ctx), kit, env.settings, {
      ContextView: () => h('div', { 'data-ctx': '1' }, 'ctx'),
      FleetView: () => h('div', { 'data-fleet': '1' }, 'fleet'),
    })
    const m = await mount(h(Panel, { ...env.host }))
    await flush()
    await settle(5)

    await click(query(m.container, '.lc-ov-pagehead .lc-agent-trigger'))
    expect(query(m.container, '.lc-agent-dock')).not.toBeNull()
    expect(env.create).toHaveBeenCalledTimes(1)

    await click(query(m.container, '.lc-agent-dock-quote'))
    expect(env.insertQuote).toHaveBeenCalledTimes(1)

    const card = query(m.container, '.lc-ov-session')
    await click(card)
    expect(query(m.container, '.lc-ext-inspector')).not.toBeNull()
    expect(query(m.container, '.lc-agent-dock')).not.toBeNull()
    expect(query(m.container, '.lc-ext-controls .lc-agent-dock-toggle')).not.toBeNull()

    await click(query(m.container, '.lc-agent-dock-quote'))
    expect(env.insertQuote).toHaveBeenCalledTimes(2)
    expect(String(env.insertQuote.mock.calls[1]?.[0])).toContain('ext:codex:session-1')

    await click(buttonByText(m.container, t('agent.dock.enableTools')))
    await click(query(m.container, '.lc-agent-dock-quote'))
    expect(env.insertQuote).toHaveBeenCalledTimes(3)

    await click(buttonByText(query(m.container, '.lc-ext-tabs'), t('tab.analysis')))
    expect(m.container.querySelector('.lc-an-subnav .lc-agent-dock-toggle')).toBeNull()

    await m.unmount()
  })

  test('NativeAnalysisView uses native sidebarRight on 0.2.3+ and falls back to embedded dock on 0.2.0-0.2.2', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        ok: true,
        parts: {
          cot: { cotFidelity: 'plaintext', findings: [] },
          semantics: { stepCount: 2, totalTokens: 500, reworkWasteShare: 0, interactions: [] },
          taskFlow: { reworkCycles: 0, phases: [], findings: [] },
          skills: { distinctSkills: 0, skills: [] },
          delegation: { branchCount: 0, peakConcurrency: 0, findingCount: 0, branches: [], findings: [] },
        },
      }),
    })))

    const modern = makeDockEnv({ agentTools: 'on', sidebarAcceptsRoot: true })
    const ModernView = makeAnalysisView(asClientCtx(modern.ctx), kit, modern.settings)
    const mModern = await mount(h(ModernView, { sessionId: 'nat-1', ...modern.host }))
    await click(query(mModern.container, '.lc-an-subnav .lc-agent-trigger'))
    expect(modern.openResource).toHaveBeenCalledOnce()
    expect(mModern.container.querySelector('.lc-agent-dock')).toBeNull()
    await mModern.unmount()

    const legacy = makeDockEnv({ agentTools: 'off', sidebarAcceptsRoot: false })
    const LegacyView = makeAnalysisView(asClientCtx(legacy.ctx), kit, legacy.settings)
    const mLegacy = await mount(h(LegacyView, { sessionId: 'nat-2', ...legacy.host }))
    expect(mLegacy.container.querySelector('.lc-an-subnav .lc-agent-dock-toggle')).toBeNull()
    await click(query(mLegacy.container, '.lc-an-subnav .lc-agent-trigger'))
    await click(buttonByText(mLegacy.container, t('agent.draftWithoutTools')))
    expect(legacy.openResource).toHaveBeenCalledOnce()
    expect(legacy.openSession).not.toHaveBeenCalled()
    expect(query(mLegacy.container, '.lc-agent-dock')).not.toBeNull()
    expect(mLegacy.container.querySelector('.lc-agent-dock-banner')).toBeNull()
    expect(query(mLegacy.container, '.lc-an-subnav .lc-agent-dock-toggle')).not.toBeNull()
    expect(query(mLegacy.container, '[data-embedded-slot]').getAttribute('data-embedded-slot')).toBe(ANALYSIS_AGENT_CHAT_SLOT)

    await click(query(mLegacy.container, '.lc-agent-dock-quote'))
    expect(legacy.insertQuote).toHaveBeenCalledTimes(1)

    await click(query(mLegacy.container, `.lc-agent-dock-icon[aria-label="${t('agent.dock.close')}"]`))
    expect(mLegacy.container.querySelector('.lc-agent-dock')).toBeNull()
    expect(query(mLegacy.container, '.lc-an-subnav .lc-agent-dock-toggle')).not.toBeNull()

    await click(query(mLegacy.container, '.lc-an-subnav .lc-agent-trigger'))
    expect(legacy.create).toHaveBeenCalledTimes(1)
    expect(query(mLegacy.container, '.lc-agent-dock')).not.toBeNull()
    expect(legacy.insertQuote).toHaveBeenCalledTimes(2)
    await mLegacy.unmount()

    const legacyOn = makeDockEnv({ agentTools: 'on', sidebarAcceptsRoot: false })
    const LegacyOnView = makeAnalysisView(asClientCtx(legacyOn.ctx), kit, legacyOn.settings)
    const mLegacyOn = await mount(h(LegacyOnView, { sessionId: 'nat-3', ...legacyOn.host }))
    await click(query(mLegacyOn.container, '.lc-an-subnav .lc-agent-trigger'))
    await click(query(mLegacyOn.container, '.lc-agent-dock-quote'))
    expect(legacyOn.insertQuote).toHaveBeenCalledTimes(1)
    await mLegacyOn.unmount()
  })
})
