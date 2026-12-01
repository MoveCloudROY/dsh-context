import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createPaseoAdapter } from '../../src/host/external/paseo'
import { assertPlainJson } from './helpers/projection'

vi.mock('node:fs/promises', { spy: true })
vi.mock('node:os', { spy: true })

const CREATED_AT = '2026-11-28T12:30:00.000Z'
const UPDATED_AT = '2026-11-28T14:30:00.000+01:00'
const CREATED_MS = Date.parse(CREATED_AT)
const UPDATED_MS = Date.parse(UPDATED_AT)
const MIB = 1024 * 1024
const EMPTY = { nodes: [], edges: [], projects: [], workspaces: [] }

let fixture: string
let root: string

async function put(path: string, contents: string): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true })
  await fs.writeFile(path, contents, 'utf8')
}

function agentPath(id: string, group = '-home-user-repo'): string {
  return join(root, 'agents', group, `${id}.json`)
}

function agent(id: string, fields: Record<string, unknown> = {}, group?: string): Promise<void> {
  return put(agentPath(id, group), JSON.stringify({ id, createdAt: CREATED_AT, updatedAt: UPDATED_AT, ...fields }, null, 2))
}

function indexFile(name: 'projects' | 'workspaces', rows: readonly unknown[]): Promise<void> {
  return put(join(root, 'projects', `${name}.json`), JSON.stringify(rows, null, 2))
}

function discover() {
  return createPaseoAdapter().discoverTopology({ root })
}

beforeEach(async () => {
  await fs.mkdir('.tmp', { recursive: true })
  fixture = await fs.mkdtemp(resolve('.tmp', 'external-paseo-'))
  root = join(fixture, '.paseo')
})

afterEach(async () => {
  vi.mocked(fs.open).mockReset()
  vi.mocked(fs.opendir).mockReset()
  vi.mocked(os.homedir).mockReset()
  await fs.rm(fixture, { recursive: true, force: true })
})

describe('Paseo topology discovery', () => {
  test('joins native pointers, spawn edges, projects, and worktrees from the disk schemas', async () => {
    await Promise.all([
      agent('parent', {
        provider: 'codex',
        cwd: '/repo',
        workspaceId: 'workspace',
        title: 'Parent agent',
        lastModeId: 'full-access',
        lastStatus: 'idle',
        config: { modeId: 'default', model: 'gpt-6', thinkingOptionId: 'high' },
        runtimeInfo: { model: 'previous-model', thinkingOptionId: 'low' },
        persistence: { provider: 'codex', sessionId: 'codex-thread', metadata: { threadId: 'older-thread' } },
      }),
      agent('child', {
        provider: 'claude', cwd: '/worktree', workspaceId: 'workspace',
        labels: { 'paseo.parent-agent-id': 'parent' },
        persistence: { provider: 'claude', sessionId: 'claude-session', nativeHandle: 'previous-session' },
        config: { modeId: 'default' },
        runtimeInfo: { model: 'opus', thinkingOptionId: 'medium' },
      }),
      agent('plugin-child', {
        provider: 'antigravity',
        labels: { 'paseo.parent-agent-id': 'child' },
        persistence: {
          provider: 'antigravity',
          sessionId: 'plugin:{"version":1,"data":{"conversationId":"previous-conversation"}}',
          metadata: { pluginProviderPersistence: { version: 1, data: { conversationId: 'conversation' } } },
        },
      }),
      indexFile('projects', [
        { projectId: 'project', rootPath: '/repo', displayName: 'Repo', kind: 'repository', archivedAt: null },
        { projectId: 'minimal', rootPath: '/another-repo', displayName: null },
        { rootPath: '/missing-id' },
        { projectId: 'missing-root' },
      ]),
      indexFile('workspaces', [
        { workspaceId: 'workspace', projectId: 'project', cwd: '/worktree', mainRepoRoot: '/repo', worktreeRoot: '/worktree',
          branch: 'feature', baseBranch: 'main', displayName: 'Worktree', isPaseoOwnedWorktree: true },
        { workspaceId: 'minimal-workspace', projectId: 'minimal', cwd: '/another-repo', worktreeRoot: null },
        null,
        { workspaceId: 'no-project', cwd: '/repo' },
        { workspaceId: 'no-cwd', projectId: 'project' },
      ]),
    ])

    const adapter = createPaseoAdapter()
    expect(adapter).toMatchObject({ orchestrator: 'paseo', version: 1 })
    const snapshot = await adapter.discoverTopology({ root })
    expect(assertPlainJson(snapshot)).toStrictEqual(snapshot)
    expect([...snapshot.nodes].sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      {
        id: 'child', provider: 'claude', workspaceId: 'workspace', model: 'opus', thinking: 'medium', mode: 'default',
        session: { id: 'ext:paseo:child', fidelity: 'full', cotFidelity: 'plaintext', createdAt: CREATED_MS, updatedAt: UPDATED_MS, cwd: '/worktree' },
        targetRef: { harness: 'claude', nativeSessionId: 'claude-session' },
      },
      {
        id: 'parent', provider: 'codex', workspaceId: 'workspace', model: 'gpt-6', thinking: 'high', mode: 'full-access', status: 'idle',
        session: { id: 'ext:paseo:parent', fidelity: 'full', cotFidelity: 'summary', createdAt: CREATED_MS, updatedAt: UPDATED_MS, cwd: '/repo', title: 'Parent agent' },
        targetRef: { harness: 'codex', nativeSessionId: 'codex-thread' },
      },
      {
        id: 'plugin-child', provider: 'antigravity',
        session: { id: 'ext:paseo:plugin-child', fidelity: 'full', cotFidelity: 'plaintext', createdAt: CREATED_MS, updatedAt: UPDATED_MS },
        targetRef: { harness: 'antigravity', nativeSessionId: 'conversation' },
      },
    ])
    expect(snapshot.edges).toEqual(expect.arrayContaining([
      { parentId: 'parent', childId: 'child', kind: 'spawn', dispatchedAt: CREATED_MS },
      { parentId: 'child', childId: 'plugin-child', kind: 'spawn', dispatchedAt: CREATED_MS },
    ]))
    expect(snapshot.edges).toHaveLength(2)
    expect(snapshot.projects).toEqual([
      { id: 'project', root: '/repo', displayName: 'Repo' },
      { id: 'minimal', root: '/another-repo' },
    ])
    expect(snapshot.workspaces).toEqual([
      { id: 'workspace', projectId: 'project', cwd: '/worktree', mainRepoRoot: '/repo', worktreeRoot: '/worktree',
        branch: 'feature', baseBranch: 'main', displayName: 'Worktree' },
      { id: 'minimal-workspace', projectId: 'minimal', cwd: '/another-repo' },
    ])
  })

  test('resolves provider-specific fallbacks and keeps unresolved agents in the graph', async () => {
    await Promise.all([
      agent('thread-fallback', { persistence: { provider: 'codex', sessionId: '../invalid', metadata: { threadId: 'thread-fallback-id' } } }),
      agent('claude-fallback', { provider: 'claude', persistence: { sessionId: '', nativeHandle: 'claude-fallback-id' } }),
      agent('plugin-fallback', { provider: 'antigravity', persistence: { sessionId: 'plugin:{"version":1,"data":{"conversationId":"plugin-fallback-id"}}' } }),
      agent('direct-plugin', { provider: 'antigravity', persistence: { sessionId: 'plugin:{"conversationId":"direct-plugin-id"}' } }),
      agent('bad-plugin', { provider: 'antigravity', persistence: { sessionId: 'plugin:{"data":' } }),
      agent('plain-plugin', { provider: 'antigravity', persistence: { sessionId: 'unconfirmed-id' } }),
      agent('empty-plugin', { provider: 'antigravity', persistence: { metadata: null, sessionId: false } }),
      agent('opencode', {
        provider: 'opencode', persistence: { provider: 'opencode', sessionId: 'unsupported-session' },
        labels: { 'paseo.parent-agent-id': 'missing-parent' }, createdAt: 0, updatedAt: -1,
      }),
      agent('inconsistent', { provider: 'codex', persistence: { provider: 'claude', sessionId: 'wrong-provider' } }),
      agent('no-provider', { persistence: { sessionId: 'unknown-provider' } }),
      agent('unstarted', { provider: 'claude', persistence: null, labels: { 'paseo.parent-agent-id': 'unstarted' } }),
    ])
    const { nodes, edges } = await discover()
    const byId = new Map(nodes.map(node => [node.id, node]))
    expect(nodes).toHaveLength(11)
    expect(byId.get('thread-fallback')?.targetRef).toEqual({ harness: 'codex', nativeSessionId: 'thread-fallback-id' })
    expect(byId.get('claude-fallback')?.targetRef).toEqual({ harness: 'claude', nativeSessionId: 'claude-fallback-id' })
    expect(byId.get('plugin-fallback')?.targetRef).toEqual({ harness: 'antigravity', nativeSessionId: 'plugin-fallback-id' })
    expect(byId.get('direct-plugin')?.targetRef).toEqual({ harness: 'antigravity', nativeSessionId: 'direct-plugin-id' })
    for (const id of ['bad-plugin', 'plain-plugin', 'empty-plugin', 'opencode', 'inconsistent', 'no-provider', 'unstarted']) {
      expect(byId.get(id)).not.toHaveProperty('targetRef')
      expect(byId.get(id)?.session).toMatchObject({ id: `ext:paseo:${id}`, fidelity: 'metadata-only', cotFidelity: 'none' })
    }
    expect(byId.get('opencode')?.session).toMatchObject({ createdAt: 0, updatedAt: 0 })
    expect(edges).toEqual([{ parentId: 'missing-parent', childId: 'opencode', kind: 'spawn', dispatchedAt: 0 }])
  })

  test('uses the user home only when the root preference is empty and rescans concurrent snapshots', async () => {
    vi.mocked(os.homedir).mockReturnValue(fixture)
    const adapter = createPaseoAdapter()
    const config = { root: '' }
    expect(await adapter.discoverTopology(config)).toEqual(EMPTY)
    await agent('current', { title: 'Before' })
    const [one, two] = await Promise.all([adapter.discoverTopology(config), adapter.discoverTopology(config)])
    expect(one.nodes).toHaveLength(1)
    expect(one).toStrictEqual(two)
    expect(one.nodes[0].session.title).toBe('Before')
    await agent('current', { title: 'After' })
    expect((await adapter.discoverTopology(config)).nodes[0].session.title).toBe('After')
    expect(await adapter.discoverTopology({ root: join(fixture, 'different-root') })).toEqual(EMPTY)
  })

  test('clamps a valid updated timestamp that predates creation', async () => {
    await agent('clock-skew', { createdAt: UPDATED_AT, updatedAt: CREATED_AT })
    const { nodes } = await discover()
    expect(nodes).toHaveLength(1)
    expect(nodes[0].session).toMatchObject({ createdAt: UPDATED_MS, updatedAt: UPDATED_MS })
  })

  test('keeps the newest metadata and matching parent edge when an agent moves directories', async () => {
    const dir = join(root, 'agents')
    for (const name of ['older', 'newer', 'backup']) await fs.mkdir(join(dir, name), { recursive: true })
    const groups: string[] = []
    for await (const entry of await fs.opendir(dir)) groups.push(entry.name)
    await agent('moving', { updatedAt: CREATED_AT, labels: { 'paseo.parent-agent-id': 'old-parent' } }, groups[0])
    await agent('moving', { updatedAt: UPDATED_AT, labels: { 'paseo.parent-agent-id': 'new-parent' } }, groups[1])
    await agent('moving', { updatedAt: CREATED_AT }, groups[2])
    const snapshot = await discover()
    expect(snapshot.nodes).toHaveLength(1)
    expect(snapshot.nodes[0].session.updatedAt).toBe(UPDATED_MS)
    expect(snapshot.edges).toEqual([{ parentId: 'new-parent', childId: 'moving', kind: 'spawn', dispatchedAt: CREATED_MS }])
  })

  test('skips malformed agents and reads valid siblings despite missing and inaccessible metadata', async () => {
    await Promise.all([
      put(agentPath('truncated'), '{"id":"truncated",'),
      put(agentPath('empty'), ''),
      put(agentPath('not-an-agent'), '[]'),
      agent('mismatch', { id: 'different' }),
      agent('bad-date', { createdAt: '2026-99-40T00:00:00Z' }),
      agent('unsafe-date', { createdAt: 1e20 }),
      agent('short-date', { createdAt: '12' }),
      agent('blocked-file'),
      agent('blocked-folder', {}, 'blocked'),
      agent('good', { updatedAt: null, labels: { 'paseo.parent-agent-id': '../bad' } }),
      indexFile('workspaces', [{ workspaceId: 'workspace', projectId: 'project', cwd: '/repo' }]),
    ])
    const real = await vi.importActual<typeof fs>('node:fs/promises')
    vi.mocked(fs.open).mockImplementation((path, flags, mode) => (
      path === agentPath('blocked-file') ? Promise.reject(new Error('EACCES')) : real.open(path, flags, mode)
    ))
    vi.mocked(fs.opendir).mockImplementation((path, options) => (
      path === join(root, 'agents', 'blocked') ? Promise.reject(new Error('EACCES')) : real.opendir(path, options)
    ))
    expect(await discover()).toEqual({
      ...EMPTY,
      nodes: [{
        id: 'good',
        session: { id: 'ext:paseo:good', createdAt: CREATED_MS, updatedAt: CREATED_MS, fidelity: 'metadata-only', cotFidelity: 'none' },
      }],
      workspaces: [{ id: 'workspace', projectId: 'project', cwd: '/repo' }],
    })
  })

  test('reads large index entries across stream chunks with escaped strings and nested ignored data', async () => {
    const prefix = '[{"projectId":"long","rootPath":"/repo","displayName":"'
    const displayName = 'a'.repeat(64 * 1024 - prefix.length - 1) + '"\\[}],\n😀' + 'b'.repeat(64 * 1024)
    const first = prefix + JSON.stringify(displayName).slice(1) + ',"extra":{"nested":[{},["],[",true]]}}'
    await put(join(root, 'projects', 'projects.json'), first + ',null,[],3,{"projectId":"next","rootPath":"/next"}]\r\n')
    await put(join(root, 'projects', 'workspaces.json'), ' \n[ \r\n\t ] ')
    expect(await discover()).toEqual({
      ...EMPTY,
      projects: [{ id: 'long', root: '/repo', displayName }, { id: 'next', root: '/next' }],
    })
  })

  test('drops a corrupt index as a unit while retaining the other index and agents', async () => {
    const row = '{"projectId":"project","rootPath":"/repo"}'
    await agent('good', { provider: 'opencode' })
    await indexFile('workspaces', [{ workspaceId: 'workspace', projectId: 'project', cwd: '/repo' }])
    for (const broken of ['', '{}', `[ ${row},`, `[${row},]`, `[${row}] extra`, `[${row}, {"bad":true]`, `[${row},}]`, '[\u00a0]']) {
      await put(join(root, 'projects', 'projects.json'), broken)
      const snapshot = await discover()
      expect(snapshot.projects, broken).toEqual([])
      expect(snapshot.workspaces).toEqual([{ id: 'workspace', projectId: 'project', cwd: '/repo' }])
      expect(snapshot.nodes).toHaveLength(1)
    }
  })

  test('rejects oversized metadata files before opening while accepting the inclusive agent size limit', async () => {
    const boundary = JSON.stringify({ id: 'boundary', createdAt: CREATED_AT }).padEnd(MIB, ' ')
    const indexPath = join(root, 'projects', 'projects.json')
    const workspacePath = join(root, 'projects', 'workspaces.json')
    await Promise.all([
      put(agentPath('boundary'), boundary),
      agent('large', { title: 'a'.repeat(MIB) }),
      indexFile('projects', [{ projectId: 'large', rootPath: '/repo' }]),
      indexFile('workspaces', [{ workspaceId: 'workspace', projectId: 'project', cwd: '/repo' }]),
    ])
    await fs.truncate(indexPath, 16 * MIB + 1)
    const snapshot = await discover()
    expect(snapshot.nodes.map(node => node.id)).toEqual(['boundary'])
    expect(snapshot.projects).toEqual([])
    expect(snapshot.workspaces).toEqual([{ id: 'workspace', projectId: 'project', cwd: '/repo' }])
    expect(vi.mocked(fs.open).mock.calls.map(([path]) => path).sort()).toEqual([agentPath('boundary'), workspacePath].sort())
  })

  test('discards the entire index if an element exceeds its byte budget before or at its delimiter', async () => {
    const first = '{"projectId":"small","rootPath":"/repo"}'
    const prefix = `[${first},{"projectId":"large","rootPath":"/repo","displayName":"`
    const indexPath = join(root, 'projects', 'projects.json')
    for (const padding of ['é'.repeat(MIB / 2), 'a'.repeat(MIB + 128 * 1024)]) {
      await put(indexPath, prefix + padding + '"}]')
      const real = await vi.importActual<typeof fs>('node:fs/promises')
      const file = await real.open(indexPath, 'r')
      const createStream = vi.spyOn(file, 'createReadStream')
      vi.mocked(fs.open).mockResolvedValueOnce(file)
      expect(await discover()).toEqual(EMPTY)
      expect(createStream).toHaveBeenCalledTimes(1)
      expect(createStream.mock.results[0].value?.destroyed).toBe(true)
    }
  })

  test('opens only allowlisted metadata and skips temporary files, nested paths, and filesystem aliases', async () => {
    const label = (id: string) => JSON.stringify({ id, createdAt: CREATED_AT })
    const outside = join(fixture, 'outside')
    await Promise.all([
      agent('good'),
      agent('bad..id'),
      agent('temporary.tmp'),
      agent('temporary-folder', {}, '.tmp'),
      agent('deep', {}, join('level', 'nested')),
      put(join(root, 'agents', 'not-a-group.json'), '{}'),
      put(join(dirname(agentPath('good')), 'other.txt'), label('other')),
      put(join(root, 'projects', 'other.json'), '[]'),
      put(join(outside, 'outside-agent.json'), label('outside-agent')),
      put(join(outside, 'outside-index.json'), '[]'),
      put(join(outside, 'linked-file.json'), label('linked-file')),
      ...['config.json', 'push-tokens.json', 'daemon-keypair.json', 'local-credential.json', 'local-credential'].flatMap(name => [
        put(join(root, name), label(name)),
        put(join(dirname(agentPath('good')), name), label(name)),
      ]),
    ])
    await fs.symlink(outside, join(root, 'agents', 'linked-group'), 'junction')
    await fs.symlink(join(outside, 'linked-file.json'), agentPath('linked-file'), 'file')
    await fs.link(join(outside, 'linked-file.json'), agentPath('hardlink'))
    await fs.symlink(join(outside, 'outside-index.json'), join(root, 'projects', 'projects.json'), 'file')
    await fs.mkdir(join(root, 'projects', 'workspaces.json'))
    vi.mocked(fs.open).mockClear()
    expect((await discover()).nodes.map(node => node.id)).toEqual(['good'])
    expect(vi.mocked(fs.open).mock.calls.map(([path]) => path)).toEqual([agentPath('good')])

    await fs.rename(join(root, 'projects'), join(fixture, 'projects-original'))
    await fs.symlink(outside, join(root, 'projects'), 'junction')
    expect((await discover()).projects).toEqual([])
    const linkedRoot = join(fixture, 'linked-root')
    await fs.symlink(root, linkedRoot, 'junction')
    expect(await createPaseoAdapter().discoverTopology({ root: linkedRoot })).toEqual(EMPTY)
  })

  test('rejects replaced, newly linked, or oversized files after opening and closes their handles', async () => {
    await agent('changing')
    const real = await vi.importActual<typeof fs>('node:fs/promises')
    for (const property of ['dev', 'ino', 'nlink', 'size'] as const) {
      const file = await real.open(agentPath('changing'), 'r')
      const stats = await file.stat()
      const read = vi.spyOn(file, 'createReadStream')
      const close = vi.spyOn(file, 'close')
      const value = property === 'size' ? MIB + 1 : stats[property] + 1
      vi.spyOn(file, 'stat').mockResolvedValueOnce(Object.assign(stats, { [property]: value }))
      vi.mocked(fs.open).mockResolvedValueOnce(file)
      expect(await discover()).toEqual(EMPTY)
      expect(read).not.toHaveBeenCalled()
      expect(close).toHaveBeenCalledTimes(1)
    }
  })

  test('stops reading and destroys the stream if a file grows past its limit after stat', async () => {
    const path = agentPath('growing')
    await agent('growing')
    const real = await vi.importActual<typeof fs>('node:fs/promises')
    const file = await real.open(path, 'r')
    const stats = await file.stat()
    const createStream = vi.spyOn(file, 'createReadStream')
    vi.spyOn(file, 'stat').mockImplementationOnce(async () => {
      await fs.appendFile(path, ' '.repeat(MIB + 1 - stats.size))
      return stats
    })
    vi.mocked(fs.open).mockResolvedValueOnce(file)
    expect(await discover()).toEqual(EMPTY)
    expect(createStream).toHaveBeenCalledExactlyOnceWith({ autoClose: false, end: MIB })
    expect(createStream.mock.results[0].value?.destroyed).toBe(true)
  })

  test('opens in read-only mode when platform-specific flags are unavailable', async () => {
    const real = await vi.importActual<typeof import('node:fs')>('node:fs')
    const { O_NOFOLLOW: _noFollow, O_NONBLOCK: _nonBlock, ...availableFlags } = real.constants
    vi.doMock('node:fs', () => ({ ...real, constants: availableFlags }))
    vi.resetModules()
    try {
      const { open } = await import('node:fs/promises')
      vi.mocked(open).mockClear()
      const { createPaseoAdapter: createAdapter } = await import('../../src/host/external/paseo')
      await agent('portable')
      const { nodes } = await createAdapter().discoverTopology({ root })
      expect(nodes.map(node => node.id)).toEqual(['portable'])
      expect(vi.mocked(open)).toHaveBeenCalledExactlyOnceWith(agentPath('portable'), real.constants.O_RDONLY)
    } finally {
      vi.doUnmock('node:fs')
      vi.resetModules()
    }
  })
})
