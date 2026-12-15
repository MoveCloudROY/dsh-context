import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test, vi } from 'vitest'
import { launchAgentDiagnosis, resolveTargetWorkspace, seedSessionDraft } from '../../src/client/agentHandoff'
import type { ClientCtx } from '../../src/client/dshFaces'

const PROMPT = 'Diagnose context growth.\nCite the relevant steps.'
const DRAFT_KEY = 'dsh.conversation.new'

function client(services: Record<string, unknown> = {}): ClientCtx {
  return { get: (name: string) => services[name] } as unknown as ClientCtx
}

function listed(snapshot: unknown) {
  const list = { getSnapshot: () => snapshot }
  return { list }
}

function storedDraft(sessionId: string): unknown {
  return JSON.parse(localStorage.getItem(`dsh.conversation.${sessionId}`) ?? 'null')
}

beforeEach(() => { localStorage.clear() })
afterEach(() => { vi.unstubAllGlobals() })

describe('resolveTargetWorkspace', () => {
  test('prefers native membership over a matching directory or explicit cwd', () => {
    const workspaces = {
      list: {
        items: [
          { workspaceId: 'by-path', path: '/catalog', sessionIds: [] },
          { workspaceId: 'owner', path: '/owner', sessionIds: ['source'] },
        ],
        getSnapshot() { return { items: this.items } },
      },
    }
    const sessions = listed({ byId: { source: { cwd: '/catalog' } } })
    assert.deepEqual(resolveTargetWorkspace(client({ workspaces, sessions }), 'source', '/explicit'), { workspaceId: 'owner' })
  })

  test('uses catalog cwd for an ungrouped session and matches a registered path first', () => {
    const sessions = listed({ byId: { source: { cwd: '/catalog' } } })
    const workspaces = listed({ items: [{ workspaceId: 'by-path', path: '/catalog', sessionIds: [] }] })
    assert.deepEqual(resolveTargetWorkspace(client({ workspaces, sessions }), 'source'), { workspaceId: 'by-path' })
    assert.deepEqual(resolveTargetWorkspace(client({ sessions }), 'source', '/explicit'), { cwd: '/catalog' })
    assert.deepEqual(resolveTargetWorkspace(client({ sessions }), 'unknown', '/explicit'), { cwd: '/explicit' })
    assert.deepEqual(resolveTargetWorkspace(client(), 'unknown'), {})
  })

  test('matches external sessions by cwd and keeps an unmatched cwd', () => {
    const external = 'ext:codex:source'
    const workspaces = listed({ items: [
      { workspaceId: 'unrelated', path: '/other', sessionIds: [external] },
      { workspaceId: 'matched', path: '/external' },
      { workspaceId: 'duplicate', path: '/external' },
    ] })
    const sessions = listed({ byId: { [external]: { cwd: '/other' } } })
    const ctx = client({ workspaces, sessions })
    assert.deepEqual(resolveTargetWorkspace(ctx, external, '/external'), { workspaceId: 'matched' })
    assert.deepEqual(resolveTargetWorkspace(ctx, external, '/unregistered'), { cwd: '/unregistered' })
    assert.deepEqual(resolveTargetWorkspace(ctx, external), {})
  })

  test('uses the persisted Overview anchor for an unscoped request', () => {
    localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'current' }))
    const workspaces = listed({ items: [{ workspaceId: 'current-workspace', sessionIds: ['current'] }] })
    const sessions = listed({ byId: { current: { cwd: '/current' }, source: { cwd: '/source' } } })
    assert.deepEqual(resolveTargetWorkspace(client({ workspaces, sessions })), { workspaceId: 'current-workspace' })
    assert.deepEqual(resolveTargetWorkspace(client({ sessions })), { cwd: '/current' })
    assert.deepEqual(resolveTargetWorkspace(client({ workspaces, sessions }), 'source'), { cwd: '/source' })
    localStorage.setItem('dsh.sessions.current', '{broken')
    assert.deepEqual(resolveTargetWorkspace(client({ workspaces, sessions })), {})
    vi.stubGlobal('localStorage', undefined)
    assert.deepEqual(resolveTargetWorkspace(client({ workspaces, sessions })), {})
  })

  test('uses the explicit project cwd when the Overview source is omitted', () => {
    localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: 'current' }))
    const workspaces = listed({ items: [
      { workspaceId: 'current-workspace', path: '/current', sessionIds: ['current'] },
      { workspaceId: 'project-workspace', path: '/project', sessionIds: [] },
    ] })
    const sessions = listed({ byId: { current: { cwd: '/current' } } })
    const ctx = client({ workspaces, sessions })
    assert.deepEqual(resolveTargetWorkspace(ctx, undefined, '/project'), { workspaceId: 'project-workspace' })
    assert.deepEqual(resolveTargetWorkspace(ctx, undefined, '/unregistered'), { cwd: '/unregistered' })
  })

  test('skips malformed or throwing workspace rows and tolerates a failed sessions snapshot', () => {
    const sessions = { list: { getSnapshot() { throw new Error('Session list unavailable') } } }
    const workspaces = listed({ items: [
      null,
      { workspaceId: '', sessionIds: ['source'] },
      { get workspaceId() { throw new Error('Workspace row unavailable') } },
      { workspaceId: 'unrelated', sessionIds: { includes: () => true } },
      { workspaceId: 'valid', path: '/explicit' },
    ] })
    assert.deepEqual(resolveTargetWorkspace(client({ workspaces, sessions }), 'source', '/explicit'), { workspaceId: 'valid' })
  })

  test('keeps cwd when the workspace snapshot is missing, malformed, or throws', () => {
    for (const workspaces of [null, { list: { getSnapshot: 1 } }, listed(null), listed({ items: {} })]) {
      assert.deepEqual(resolveTargetWorkspace(client({ workspaces }), 'source', '/explicit'), { cwd: '/explicit' })
    }
    const ctx = client({
      get workspaces() { throw new Error('Workspace service unavailable') },
      sessions: listed({ byId: { source: { cwd: '/catalog' } } }),
    })
    assert.deepEqual(resolveTargetWorkspace(ctx, 'source', '/explicit'), { cwd: '/catalog' })
  })
})

describe('seedSessionDraft', () => {
  test('preserves saved conversation fields and updates a live binding after persistence', () => {
    const other = { viewRequest: { view: 'context', focus: { kind: 'step', seq: 3 } } }
    localStorage.setItem(DRAFT_KEY, JSON.stringify({ ...other, draft: 'Old draft', view: 'context' }))
    const binding = { sessionId: 'new' }
    const sessions = { binding: vi.fn(function (this: unknown, id: string) {
      assert.equal(this, sessions)
      assert.equal(id, 'new')
      return binding
    }) }
    const expected = { ...other, draft: PROMPT, view: 'chat' }
    const input = { requestDraftInitialization: vi.fn(function (this: unknown) {
      assert.equal(this, input)
      assert.deepEqual(storedDraft('new'), expected)
      return 'applied'
    }) }
    assert.equal(seedSessionDraft(client({ sessions, conversation: { input } }), 'new', PROMPT), true)
    assert.deepEqual(storedDraft('new'), expected)
    assert.deepEqual(input.requestDraftInitialization.mock.calls, [[binding, { prompt: PROMPT, whenDraftExists: 'replace' }]])
    assert.deepEqual(input.requestDraftInitialization.mock.results, [{ type: 'return', value: 'applied' }])
    assert.deepEqual(sessions.binding.mock.calls, [['new']])
  })

  test('replaces malformed storage values and skips initialization without a live binding', () => {
    const requestDraftInitialization = vi.fn()
    const conversation = { input: { requestDraftInitialization } }
    const withUnboundSession = client({ conversation, sessions: { binding: vi.fn() } })
    for (const raw of ['{broken', '["unexpected"]']) {
      localStorage.setItem(DRAFT_KEY, raw)
      assert.equal(seedSessionDraft(withUnboundSession, 'new', PROMPT), true)
      assert.deepEqual(storedDraft('new'), { draft: PROMPT, view: 'chat' })
    }
    assert.equal(seedSessionDraft(client({ conversation }), 'new', PROMPT), true)
    assert.deepEqual(requestDraftInitialization.mock.calls, [])
  })

  test('reports live success without storage and reports failure when the input also blocks', () => {
    vi.stubGlobal('localStorage', undefined)
    const binding = { sessionId: 'new' }
    const requestDraftInitialization = vi.fn().mockReturnValueOnce('applied').mockReturnValueOnce('blocked')
    const ctx = client({ conversation: { input: { requestDraftInitialization } }, sessions: { binding: () => binding } })
    assert.equal(seedSessionDraft(ctx, 'new', PROMPT), true)
    assert.equal(seedSessionDraft(ctx, 'new', PROMPT), false)
    const options = { prompt: PROMPT, whenDraftExists: 'replace' }
    assert.deepEqual(requestDraftInitialization.mock.calls, [[binding, options], [binding, options]])
  })

  test('keeps a persisted draft when live initialization throws', () => {
    const sessions = { binding: () => ({ sessionId: 'new' }) }
    const conversation = { input: { requestDraftInitialization() { throw new Error('Binding released') } } }
    assert.equal(seedSessionDraft(client({ conversation, sessions }), 'new', PROMPT), true)
    assert.deepEqual(storedDraft('new'), { draft: PROMPT, view: 'chat' })
  })
})

describe('launchAgentDiagnosis', () => {
  test('creates a fresh session in the owning workspace and seeds it before opening the sidebar', async () => {
    const id = 'new /?#'
    localStorage.setItem('dsh.conversation.source', JSON.stringify({ draft: 'Unsent draft', view: 'context' }))
    const sessions = { create: vi.fn(async function (this: unknown) {
      assert.equal(this, sessions)
      return id
    }) }
    const openResource = vi.fn(() => {
      assert.deepEqual(storedDraft(id), { draft: PROMPT, view: 'chat' })
    })
    const openSession = vi.fn()
    const workspaces = listed({ items: [{ workspaceId: 'owner', sessionIds: ['source'] }] })
    const ctx = client({ sessions, workspaces, sidebarRight: { openResource }, uiWorkspace: { openSession } })
    assert.deepEqual(await launchAgentDiagnosis(ctx, { sourceSessionId: 'source', prompt: PROMPT, preferSidebar: true }), {
      ok: true, sessionId: id, placement: 'sidebar', draftApplied: true,
    })
    assert.deepEqual(sessions.create.mock.calls, [[{ workspaceId: 'owner' }]])
    assert.deepEqual(openResource.mock.calls, [['dsh-resource://subagentchat/session/new%20%2F%3F%23', { kind: 'subagentchat', preferNewPane: true }]])
    assert.deepEqual(openSession.mock.calls, [])
    assert.deepEqual(storedDraft('source'), { draft: 'Unsent draft', view: 'context' })
  })

  test('opens the main conversation when the older sidebar rejects root chat addresses', async () => {
    const create = vi.fn(async () => 'new')
    const openResource = vi.fn(() => { throw new Error('No registered tab type claims this address') })
    const uiWorkspace = { openSession: vi.fn(function (this: unknown) {
      assert.equal(this, uiWorkspace)
      assert.deepEqual(storedDraft('new'), { draft: PROMPT, view: 'chat' })
    }) }
    const ctx = client({ sessions: { create }, sidebarRight: { openResource }, uiWorkspace })
    assert.deepEqual(await launchAgentDiagnosis(ctx, { sourceSessionId: 'ext:claude:source', cwd: '/cwd', prompt: PROMPT, preferSidebar: true }), {
      ok: true, sessionId: 'new', placement: 'main', draftApplied: true,
    })
    assert.deepEqual(create.mock.calls, [[{ cwd: '/cwd' }]])
    assert.equal(openResource.mock.calls.length, 1)
    assert.deepEqual(uiWorkspace.openSession.mock.calls, [['new']])
  })

  test('supports the main view without a sidebar service and reports unavailable draft storage', async () => {
    const openSession = vi.fn()
    const create = vi.fn(async () => 'new')
    const ctx = client({ sessions: { create }, uiWorkspace: { openSession } })
    vi.stubGlobal('localStorage', { getItem: () => null, setItem() { throw new Error('Storage quota exceeded') } })
    assert.deepEqual(await launchAgentDiagnosis(ctx, { prompt: PROMPT, preferSidebar: true }), {
      ok: true, sessionId: 'new', placement: 'main', draftApplied: false,
    })
    assert.deepEqual(create.mock.calls, [[{}]])
    assert.deepEqual(openSession.mock.calls, [['new']])
  })

  test.each(['main', 'sidebar'] as const)('initializes the draft after %s navigation binds the session', async (placement) => {
    vi.stubGlobal('localStorage', undefined)
    const binding = { sessionId: 'new' }
    let opened = false
    const open = vi.fn(() => { opened = true })
    const sessions = {
      create: async () => 'new',
      binding: vi.fn(() => opened ? binding : undefined),
    }
    const requestDraftInitialization = vi.fn(() => 'applied')
    const ctx = client({
      sessions,
      conversation: { input: { requestDraftInitialization } },
      sidebarRight: { openResource: open },
      uiWorkspace: { openSession: open },
    })
    const result = await launchAgentDiagnosis(ctx, { prompt: PROMPT, preferSidebar: placement === 'sidebar' })
    assert.deepEqual(result, { ok: true, sessionId: 'new', placement, draftApplied: true })
    assert.equal(open.mock.calls.length, 1)
    assert.deepEqual(sessions.binding.mock.calls, [['new'], ['new']])
    assert.deepEqual(requestDraftInitialization.mock.calls, [[binding, { prompt: PROMPT, whenDraftExists: 'replace' }]])
  })

  test('opens directly in the main view when sidebar placement is omitted', async () => {
    const openResource = vi.fn()
    const openSession = vi.fn()
    const ctx = client({ sessions: { create: async () => 'new' }, sidebarRight: { openResource }, uiWorkspace: { openSession } })
    assert.deepEqual(await launchAgentDiagnosis(ctx, { prompt: PROMPT }), {
      ok: true, sessionId: 'new', placement: 'main', draftApplied: true,
    })
    assert.deepEqual(openResource.mock.calls, [])
    assert.deepEqual(openSession.mock.calls, [['new']])
  })

  test('copies the brief when creation or navigation is unavailable', async () => {
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    const create = vi.fn(async () => 'new')
    const contexts = [
      client(),
      client({ get sessions() { throw new Error('Service disposed') } }),
      client({ sessions: { create } }),
      client({ sessions: { create }, uiWorkspace: { openSession() { throw new Error('Navigation disposed') } } }),
    ]
    for (const ctx of contexts) {
      assert.deepEqual(await launchAgentDiagnosis(ctx, { prompt: PROMPT }), {
        ok: true, placement: 'clipboard', draftApplied: false,
      })
    }
    assert.deepEqual(writeText.mock.calls, contexts.map(() => [PROMPT]))
    assert.deepEqual(create.mock.calls, [[{}], [{}]])
  })

  test('reports unavailable when clipboard access is denied or missing', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('Permission denied')) } })
    assert.deepEqual(await launchAgentDiagnosis(client(), { prompt: PROMPT }), { ok: false, reason: 'unavailable' })
    vi.stubGlobal('navigator', {})
    assert.deepEqual(await launchAgentDiagnosis(client(), { prompt: PROMPT }), { ok: false, reason: 'unavailable' })
  })

  test('reports creation failures without opening, seeding, or copying the brief', async () => {
    const openSession = vi.fn()
    const writeText = vi.fn()
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    const create = vi.fn()
      .mockRejectedValueOnce(new Error('Workspace was removed'))
      .mockRejectedValueOnce('Host disconnected')
      .mockRejectedValueOnce({ code: 'refused' })
      .mockResolvedValueOnce('')
    const ctx = client({ sessions: { create }, uiWorkspace: { openSession } })
    const failure = { ok: false, reason: 'create-failed' }
    assert.deepEqual(await launchAgentDiagnosis(ctx, { prompt: PROMPT }), { ...failure, message: 'Workspace was removed' })
    assert.deepEqual(await launchAgentDiagnosis(ctx, { prompt: PROMPT }), { ...failure, message: 'Host disconnected' })
    assert.deepEqual(await launchAgentDiagnosis(ctx, { prompt: PROMPT }), failure)
    assert.deepEqual(await launchAgentDiagnosis(ctx, { prompt: PROMPT }), failure)
    assert.deepEqual(openSession.mock.calls, [])
    assert.deepEqual(writeText.mock.calls, [])
    assert.equal(localStorage.length, 0)
  })
})
