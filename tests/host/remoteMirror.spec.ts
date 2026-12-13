import { Buffer } from 'node:buffer'
import { copyFile, link, mkdir, mkdtemp, open, readFile, readdir, rename, rm, symlink, truncate, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRemoteMirrorManager, RemoteMirrorManager } from '../../src/host/external/remoteMirror'
import { ALLOWED_MAX_FILE_BYTES } from '../../src/host/external/remoteTransport'
import type { RemoteChunkResult, RemoteFileEntry, RemotePaseoSpec, RemoteTransport } from '../../src/host/external/remoteTypes'

vi.mock('node:fs/promises', { spy: true })

const hostId = 'lab'
const remote: RemotePaseoSpec = { id: hostId, label: 'lab.test', endpoint: 'me@lab.test', transport: 'ssh', source: 'configured' }
const custom = { ...remote, label: 'Build lab' }
const project = 'paseo/projects/projects.json'
const workspace = 'paseo/projects/workspaces.json'
const claudeId = '13572468-1357-abcd-2468-0123456789ab'
const otherId = '12345678-1234-abcd-2468-0123456789ab'
const claude = `claude/projects/group/${claudeId}.jsonl`
const otherClaude = `claude/projects/group/${otherId}.jsonl`
const child = `claude/projects/group/${claudeId}/subagents/agent-worker.jsonl`
const antigravity = 'antigravity/brain/gravity/.system_generated/logs/transcript_full.jsonl'
const codex = 'codex/sessions/2026/12/04/rollout-unrelated-name.jsonl'
const otherCodex = 'codex/archived_sessions/older-rollout.jsonl'

interface FixtureFile {
  entry: RemoteFileEntry
  data: Buffer
  codexId?: string
}

function fixtureFile(relPath: string, content: string, extra: Partial<RemoteFileEntry> = {}, codexId?: string): FixtureFile {
  const data = Buffer.from(content)
  return {
    entry: { relPath, absPath: `/home/remote/${relPath}`, size: data.length, mtimeMs: 2, ino: 3, ...extra },
    data,
    ...(codexId === undefined ? {} : { codexId }),
  }
}

function metadata(provider: string, id: string, sessionId: string) {
  const target = provider === 'antigravity' ? `plugin:${JSON.stringify({ data: { conversationId: sessionId } })}` : sessionId
  return fixtureFile(`paseo/agents/repo/${id}.json`, JSON.stringify({
    id, provider, createdAt: 1, persistence: { sessionId: target },
  }))
}

function transportFixture(initial: readonly FixtureFile[] = []) {
  const files = new Map(initial.map(file => [file.entry.relPath, file]))
  const probe = vi.fn<RemoteTransport['probe']>().mockResolvedValue({ hostname: 'remote-machine' })
  const listFiles = vi.fn<RemoteTransport['listFiles']>().mockImplementation(filter => Promise.resolve(
    [...files.values()]
      .filter(file => filter?.sessionIds === undefined || !file.entry.relPath.startsWith('codex/')
        || (file.codexId !== undefined && filter.sessionIds.has(file.codexId)))
      .map(file => file.entry),
  ))
  const readChunk = vi.fn<RemoteTransport['readChunk']>().mockImplementation(({ relPath }, offset, bytes) => {
    const file = files.get(relPath)
    if (file === undefined) return Promise.resolve(null)
    const data = file.data.subarray(offset, offset + bytes)
    return Promise.resolve({ data, size: file.data.length, eof: offset + data.length >= file.data.length })
  })
  const dispose = vi.fn<NonNullable<RemoteTransport['dispose']>>().mockResolvedValue(undefined)
  const transport = { kind: 'ssh', probe, listFiles, readChunk, dispose } satisfies RemoteTransport
  const factory = vi.fn<(spec: RemotePaseoSpec) => RemoteTransport>().mockReturnValue(transport)
  return { files, ...transport, factory }
}

function deferred<T>() {
  let release: (value: T) => void = () => { throw new Error('Deferred value was not initialized') }
  const promise = new Promise<T>((resolve) => { release = resolve })
  return { promise, release }
}

let directory: string
let root: string
let now: number
const managers = new Set<RemoteMirrorManager>()

beforeEach(async () => {
  await mkdir('.tmp', { recursive: true })
  directory = await mkdtemp(resolve('.tmp', 'p2c-mirror-'))
  root = join(directory, 'mirror')
  now = 1000
})

afterEach(async () => {
  await Promise.all([...managers].map(manager => manager.dispose()))
  managers.clear()
  vi.mocked(copyFile).mockReset()
  vi.mocked(open).mockReset()
  vi.unstubAllEnvs()
  await rm(directory, { recursive: true, force: true })
})

type Options = NonNullable<Parameters<typeof createRemoteMirrorManager>[0]>

function managerFor(fixture: ReturnType<typeof transportFixture>, options?: Options, specs: readonly RemotePaseoSpec[] = [remote]) {
  const manager = createRemoteMirrorManager({ rootDir: root, transportFactory: fixture.factory, now: () => now, ...options })
  managers.add(manager)
  manager.configure(specs)
  return manager
}

function local(path: string, id = hostId): string {
  return join(root, id, path)
}

async function writeLocal(path: string, value: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, value)
}

function assertMissing(path: string) {
  return expect(readFile(local(path), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
}

async function manifest(): Promise<unknown> {
  return JSON.parse(await readFile(local('manifest.json'), 'utf8'))
}

describe('remote mirror scope and reuse', () => {
  it('syncs Paseo first, then only referenced transcripts, and reopens the mirror offline', async () => {
    const paseo = [fixtureFile(project, '[]'), metadata('claude', 'p-claude', claudeId), metadata('codex', 'p-codex', 'thread'),
      metadata('antigravity', 'p-gravity', 'gravity'), metadata('other', 'p-metadata', 'ignored')]
    const remoteFiles = [fixtureFile(claude, 'Claude'), fixtureFile(otherClaude, 'Unused Claude'), fixtureFile(child, 'Claude child'),
      fixtureFile(codex, 'Codex', { mtimeMs: 50 }, 'thread'), fixtureFile(otherCodex, 'Unused Codex', {}, 'other-thread'),
      fixtureFile(antigravity, 'Gravity', { mtimeMs: 10 }), ...paseo]
    const fixture = transportFixture(remoteFiles)
    const changed = vi.fn()
    const manager = managerFor(fixture, { onChange: changed }, [remote, { ...remote, id: '../outside' }])
    expect(manager.hosts()).toEqual([{ hostId, label: remote.label, transport: 'ssh', status: 'idle' }])
    expect(manager.mirrorRoots(hostId)).toEqual({
      hostId, label: remote.label, root: local(''), paseo: local('paseo'), claude: local('claude/projects'), codex: local('codex'),
      antigravity: local('antigravity/brain'),
    })
    expect(manager.mirrorRoots('../outside')).toBeUndefined()
    expect(await manager.syncHost('missing')).toBe(false)
    expect(await manager.syncHost(hostId)).toBe(true)
    expect(fixture.readChunk.mock.calls.map(([entry, offset, bytes]) => [entry.relPath, offset, bytes])).toEqual(
      [...paseo.map(file => file.entry.relPath), codex, claude, child, antigravity].map(path => [path, 0, 1024 * 1024]),
    )
    expect(fixture.listFiles.mock.calls.map(([filter]) => filter)).toEqual([
      { prefixes: ['paseo'] },
      { prefixes: ['claude', 'codex', 'antigravity'] },
      { sessionIds: new Set(['thread']), prefixes: ['codex'] },
    ])
    expect(fixture.dispose).toHaveBeenCalledOnce()
    expect(changed).toHaveBeenCalledExactlyOnceWith(hostId)
    expect(manager.hosts()).toEqual([{ hostId, label: 'remote-machine', transport: 'ssh', status: 'ready', lastSyncAt: now }])
    await expect(manifest()).resolves.toMatchObject({
      version: 1, hostId, label: 'remote-machine', lastSyncAt: now,
      files: { [codex]: { ...fixture.files.get(codex)?.entry, syncedBytes: 5, lastAccessedAt: now } },
    })
    await assertMissing(otherClaude)
    await assertMissing(otherCodex)
    for (const [path, content] of [[claude, 'Claude'], [child, 'Claude child'], [codex, 'Codex'], [antigravity, 'Gravity']]) {
      await expect(readFile(local(path), 'utf8')).resolves.toBe(content)
    }

    await manager.dispose()
    const restored = managerFor(fixture)
    await expect(readFile(join(restored.mirrorRoots(hostId)?.paseo ?? '', 'projects', 'projects.json'), 'utf8')).resolves.toBe('[]')
    fixture.readChunk.mockClear()
    fixture.probe.mockResolvedValueOnce(null)
    expect(await restored.syncHost(hostId)).toBe(false)
    expect(restored.hosts()).toEqual([{ hostId, label: 'remote-machine', transport: 'ssh', status: 'offline', lastSyncAt: now }])
    expect(fixture.readChunk).not.toHaveBeenCalled()
    now++
    expect(await restored.syncHost(hostId, { force: true })).toBe(true)
    expect(fixture.readChunk).not.toHaveBeenCalled()
    await expect(manifest()).resolves.toMatchObject({ lastSyncAt: now })
  })

  it('prioritizes real Codex header matches and direct transcript requests ahead of newer references', async () => {
    const fixture = transportFixture([
      metadata('codex', 'p-codex', 'normal-thread'), metadata('claude', 'p-claude', claudeId),
      fixtureFile(codex, 'normal', { mtimeMs: 90 }, 'normal-thread'), fixtureFile(otherCodex, 'urgent', { mtimeMs: 1 }, 'urgent-thread'),
      fixtureFile(claude, 'normal', { mtimeMs: 80 }), fixtureFile(otherClaude, 'urgent', { mtimeMs: 2 }),
    ])
    const manager = managerFor(fixture, {}, [custom])
    expect(await manager.syncHost(hostId, { prioritySessionIds: ['urgent-thread', otherId] })).toBe(true)
    expect(fixture.listFiles.mock.calls.map(([filter]) => filter?.sessionIds)).toEqual([
      undefined, undefined, new Set(['normal-thread']), new Set(['urgent-thread', otherId]),
    ])
    expect(fixture.readChunk.mock.calls.slice(2).map(([entry]) => entry.relPath)).toEqual([otherClaude, otherCodex, codex, claude])
    expect(manager.hosts()[0].label).toBe(custom.label)
    fixture.listFiles.mockClear()
    expect(await manager.syncHost(hostId, { prioritySessionIds: ['normal-thread'] })).toBe(true)
    expect(fixture.listFiles.mock.calls.map(([filter]) => filter?.sessionIds)).toEqual([undefined, undefined, new Set(['normal-thread'])])
  })

  it('avoids Codex header scans with no candidates or references', async () => {
    const fixture = transportFixture([fixtureFile(codex, 'unused', {}, 'unused')])
    const manager = managerFor(fixture)
    expect(await manager.syncHost(hostId)).toBe(true)
    expect(fixture.listFiles).toHaveBeenCalledTimes(2)
    expect(fixture.readChunk).not.toHaveBeenCalled()
    fixture.files.clear()
    expect(await manager.ensureSessionSynced(hostId, 'not-present', new AbortController().signal)).toBe(true)
    expect(fixture.listFiles).toHaveBeenCalledTimes(4)
  })

  it('batches small Paseo metadata files via readBatch and falls back cleanly on large or partial responses', async () => {
    const smallA = metadata('claude', 'batch-a', claudeId)
    const smallB = metadata('codex', 'batch-b', 'thread-b')
    const smallC = metadata('claude', 'batch-c', otherId)
    const largeMeta = fixtureFile('paseo/agents/proj/large.json', 'x'.repeat(20_000), { mtimeMs: 5 })
    const fixture = transportFixture([smallA, smallB, smallC, largeMeta])
    const readBatch = vi.fn().mockImplementation(async (entries: readonly { relPath: string }[]) =>
      entries.map(entry => {
        const stored = fixture.files.get(entry.relPath)!
        return { relPath: entry.relPath, size: stored.data.length, data: stored.data }
      }))
    const observedPhases: string[] = []
    const origList = fixture.listFiles.getMockImplementation()!
    fixture.listFiles.mockImplementation(async (filter, signal) => {
      const host = manager.hosts()[0]
      if (host?.phase !== undefined) observedPhases.push(host.phase)
      return origList(filter, signal)
    })
    const manager = managerFor(fixture, {
      transportFactory: spec => ({ ...fixture.factory(spec), readBatch }),
      onProgress: () => {
        const host = manager.hosts()[0]
        if (host?.phase !== undefined) observedPhases.push(`${host.phase}:${host.syncedFiles ?? ''}/${host.totalFiles ?? ''}`)
      },
    })
    const sync = manager.syncHost(hostId)
    expect(manager.hosts()[0]).toMatchObject({ status: 'syncing', phase: 'connecting' })
    expect(await sync).toBe(true)
    expect(readBatch).toHaveBeenCalledTimes(1)
    expect(fixture.readChunk.mock.calls.map(([entry]) => entry.relPath)).toEqual([largeMeta.entry.relPath])
    expect(observedPhases).toContain('listing')
    expect(observedPhases.some(entry => entry.startsWith('metadata:'))).toBe(true)
    await expect(readFile(local(smallA.entry.relPath), 'utf8')).resolves.toBe(smallA.data.toString())

    fixture.readChunk.mockClear()
    readBatch.mockResolvedValueOnce(null)
    smallA.entry.mtimeMs += 1
    expect(await manager.syncHost(hostId, { force: true })).toBe(true)
    expect(fixture.readChunk.mock.calls.map(([entry]) => entry.relPath)).toEqual([smallA.entry.relPath])

    fixture.readChunk.mockClear()
    readBatch.mockResolvedValueOnce([{ relPath: 'paseo/agents/proj/unknown.json', size: 2, data: Buffer.from('{}') }])
    smallA.entry.mtimeMs += 1
    expect(await manager.syncHost(hostId, { force: true })).toBe(true)
    expect(fixture.readChunk.mock.calls.map(([entry]) => entry.relPath)).toEqual([smallA.entry.relPath])

    fixture.readChunk.mockClear()
    smallA.entry.mtimeMs += 1
    smallB.entry.mtimeMs += 1
    smallC.entry.mtimeMs += 1
    readBatch.mockImplementationOnce(async (entries: readonly { relPath: string }[]) =>
      entries
        .filter(entry => entry.relPath !== smallB.entry.relPath)
        .map(entry => {
          const stored = fixture.files.get(entry.relPath)!
          return { relPath: entry.relPath, size: stored.data.length, data: stored.data }
        }))
    expect(await manager.syncHost(hostId, { force: true })).toBe(true)
    expect(fixture.readChunk.mock.calls.map(([entry]) => entry.relPath)).toEqual([smallB.entry.relPath])

    const outside = join(directory, 'batch-outside.json')
    await writeLocal(outside, 'outside')
    await unlink(local(smallB.entry.relPath))
    await symlink(outside, local(smallB.entry.relPath), 'file')
    smallB.entry.mtimeMs += 1
    expect(await manager.syncHost(hostId, { force: true })).toBe(true)
    await expect(readFile(outside, 'utf8')).resolves.toBe('outside')
  })

  it('preempts an active sync for urgent sessions, skips transcript_full during urgent drain, and resolves waiters cleanly on failure', async () => {
    const agMain = 'antigravity/brain/gravity/.system_generated/logs/transcript.jsonl'
    const agFull = 'antigravity/brain/gravity/.system_generated/logs/transcript_full.jsonl'
    const smallA = metadata('antigravity', 'a', 'gravity')
    const smallB = metadata('codex', 'b', 'thread')
    const fixture = transportFixture([
      smallA, smallB,
      fixtureFile(agMain, 'main-log', { mtimeMs: 10 }),
      fixtureFile(agFull, 'full-log', { mtimeMs: 20 }),
      fixtureFile(codex, 'codex-log', { mtimeMs: 15 }, 'thread'),
    ])
    const gate = deferred<void>()
    const batchStarted = deferred<void>()
    const readBatch = vi.fn().mockImplementation(async (entries: readonly { relPath: string }[]) => {
      batchStarted.release()
      await gate.promise
      return entries.slice(0, 1).map(entry => {
        const stored = fixture.files.get(entry.relPath)!
        return { relPath: entry.relPath, size: stored.data.length, data: stored.data }
      })
    })
    const onChange = vi.fn()
    const observedProgress: Array<ReturnType<RemoteMirrorManager['downloadProgress']>> = []
    const origReadChunk = fixture.readChunk.getMockImplementation()!
    fixture.readChunk.mockImplementation(async (entry, offset, maxBytes, signal) => {
      const chunk = await origReadChunk(entry, offset, maxBytes, signal)
      if (entry.relPath === agMain) {
        observedProgress.push(manager.downloadProgress(hostId, 'gravity'))
        observedProgress.push(manager.downloadProgress(hostId, 'other'))
      }
      return chunk
    })
    const manager = managerFor(fixture, {
      transportFactory: spec => ({ ...fixture.factory(spec), readBatch }),
      onChange,
    })
    expect(manager.downloadProgress('missing', 'gravity')).toBeUndefined()
    expect(await manager.prioritizeSession('missing', 'gravity')).toBe(false)
    const sync = manager.syncHost(hostId)
    await batchStarted.promise
    const urgent = manager.prioritizeSession(hostId, 'gravity')
    const urgentDup = manager.prioritizeSession(hostId, 'gravity')
    const urgentCodex = manager.prioritizeSession(hostId, 'thread')
    gate.release()
    expect(await Promise.all([urgent, urgentDup, urgentCodex])).toEqual([true, true, true])
    expect(observedProgress).toEqual([{ syncedBytes: 0, totalBytes: 8 }, undefined])
    expect(manager.downloadProgress(hostId, 'gravity')).toBeUndefined()
    await expect(readFile(local(agMain), 'utf8')).resolves.toBe('main-log')
    await expect(readFile(local(codex), 'utf8')).resolves.toBe('codex-log')
    expect(onChange).toHaveBeenCalledWith(hostId)
    expect(await sync).toBe(true)
    await expect(readFile(local(agFull), 'utf8')).resolves.toBe('full-log')

    fixture.files.delete(codex)
    expect(await manager.prioritizeSession(hostId, 'not-present')).toBe(true)
    expect(await manager.syncHost(hostId)).toBe(true)

    let tailPromise: Promise<boolean> | undefined
    fixture.dispose.mockImplementationOnce(() => { tailPromise = manager.prioritizeSession(hostId, 'gravity'); return Promise.resolve() })
    expect(await manager.syncHost(hostId, { force: true })).toBe(true)
    expect(await tailPromise).toBe(true)
    expect(await manager.syncHost(hostId)).toBe(true)

    let queuedUrgent: Promise<boolean> | undefined
    fixture.dispose.mockImplementationOnce(() => { queuedUrgent = manager.prioritizeSession(hostId, 'gravity'); return Promise.resolve() })
    const firstPass = manager.syncHost(hostId, { force: true })
    const secondPass = manager.syncHost(hostId, { force: true, prioritySessionIds: ['queued-id'] })
    expect(await Promise.all([firstPass, secondPass])).toEqual([true, true])
    expect(await queuedUrgent).toBe(true)

    let abortedQueuedUrgent: Promise<boolean> | undefined
    const abortQueued = new AbortController()
    fixture.dispose.mockImplementationOnce(() => {
      abortQueued.abort()
      abortedQueuedUrgent = manager.prioritizeSession(hostId, 'gravity')
      return Promise.resolve()
    })
    const passA = manager.syncHost(hostId, { force: true })
    const passB = manager.syncHost(hostId, { force: true, prioritySessionIds: ['q'], signal: abortQueued.signal })
    expect(await Promise.all([passA, passB])).toEqual([true, false])
    expect(await abortedQueuedUrgent).toBe(true)
    expect(await manager.syncHost(hostId)).toBe(true)

    fixture.probe.mockResolvedValueOnce(null)
    expect(await manager.prioritizeSession(hostId, 'offline-id')).toBe(false)
    const stalled = deferred<null>()
    fixture.probe.mockReturnValueOnce(stalled.promise)
    const pendingAbort = manager.prioritizeSession(hostId, 'removed-id')
    manager.configure([])
    stalled.release(null)
    expect(await pendingAbort).toBe(false)
  })

  it('uses the existing DSH storage path by default', async () => {
    vi.stubEnv('DSH_HOME', directory)
    const manager = new RemoteMirrorManager()
    managers.add(manager)
    manager.configure([remote])
    expect(manager.mirrorRoots(hostId)?.root).toBe(join(directory, 'storages', 'dsh-context', 'remote-paseo', hostId))
  })
})

describe('remote mirror transfers', () => {
  it('appends only remote suffix bytes and replaces truncated, rotated or tampered files', async () => {
    const fixture = transportFixture([fixtureFile(claude, 'old\n'), metadata('claude', 'agent', claudeId)])
    const manager = managerFor(fixture, { chunkBytes: 3 })
    expect(await manager.syncHost(hostId)).toBe(true)
    for (const [content, ino, offsets] of [
      { content: 'old\nnew\n', ino: 3, offsets: [4, 7] },
      { content: 'x', ino: 3, offsets: [0] },
      { content: 'rotate', ino: 8, offsets: [0, 3] },
      { content: 'rewrite', ino: 8, offsets: [0, 3, 6] },
      { content: 'rewrite', ino: 8, offsets: [0, 3, 6] },
    ].map(({ content, ino, offsets }) => [content, ino, offsets] as const)) {
      if (content === 'rewrite') await truncate(local(claude), 1)
      fixture.files.set(claude, fixtureFile(claude, content, { ino, mtimeMs: ++now }))
      fixture.readChunk.mockClear()
      expect(await manager.syncHost(hostId)).toBe(true)
      expect(fixture.readChunk.mock.calls.map(([, offset]) => offset)).toEqual(offsets)
      await expect(readFile(local(claude), 'utf8')).resolves.toBe(content)
    }
    expect(await readdir(dirname(local(claude)))).toEqual([`${claudeId}.jsonl`])
  })

  it('waits for an entire append before making it visible and aborts without exposing partial bytes', async () => {
    const fixture = transportFixture([fixtureFile(claude, 'one'), metadata('claude', 'agent', claudeId)])
    const changed = vi.fn()
    const manager = managerFor(fixture, { onChange: changed })
    expect(await manager.syncHost(hostId)).toBe(true)
    fixture.files.set(claude, fixtureFile(claude, 'onetwothree'))
    const requested = deferred<void>()
    const chunk = deferred<RemoteChunkResult>()
    const controller = new AbortController()
    fixture.readChunk.mockResolvedValueOnce({ data: Buffer.from('two'), size: 11, eof: false })
    fixture.readChunk.mockImplementationOnce(() => {
      requested.release()
      return chunk.promise
    })
    const sync = manager.syncHost(hostId, { signal: controller.signal })
    await requested.promise
    await expect(readFile(local(claude), 'utf8')).resolves.toBe('one')
    controller.abort()
    chunk.release({ data: Buffer.from('three'), size: 11, eof: true })
    expect(await sync).toBe(false)
    await vi.waitFor(() => expect(manager.hosts()[0].status).toBe('ready'))
    await expect(readFile(local(claude), 'utf8')).resolves.toBe('one')
    expect(await readdir(dirname(local(claude)))).toEqual([`${claudeId}.jsonl`])
    expect(changed).toHaveBeenCalledTimes(1)
    expect(fixture.dispose).toHaveBeenCalledTimes(2)
    expect(await manager.syncHost(hostId)).toBe(true)
    await expect(readFile(local(claude), 'utf8')).resolves.toBe('onetwothree')
  })

  it('reads through bounded growth and accepts an empty file', async () => {
    const fixture = transportFixture([fixtureFile(project, ''), fixtureFile(workspace, '[1]')])
    const manager = managerFor(fixture)
    fixture.readChunk.mockResolvedValueOnce({ data: Buffer.alloc(0), size: 0, eof: true })
    fixture.readChunk.mockResolvedValueOnce({ data: Buffer.from('[1,2]'), size: 5, eof: true })
    expect(await manager.syncHost(hostId)).toBe(true)
    await expect(readFile(local(project), 'utf8')).resolves.toBe('')
    await expect(readFile(local(workspace), 'utf8')).resolves.toBe('[1,2]')
    await expect(manifest()).resolves.toMatchObject({ files: { [workspace]: { syncedBytes: 5, size: 5 } } })
  })

  it('replaces growing Paseo JSON even when the remote inode stays the same', async () => {
    const fixture = transportFixture([fixtureFile(project, '[1]')])
    const manager = managerFor(fixture)
    expect(await manager.syncHost(hostId)).toBe(true)
    fixture.files.set(project, fixtureFile(project, '[2,3]'))
    fixture.readChunk.mockClear()
    expect(await manager.syncHost(hostId)).toBe(true)
    expect(fixture.readChunk.mock.calls.map(([, offset]) => offset)).toEqual([0])
    await expect(readFile(local(project), 'utf8')).resolves.toBe('[2,3]')
  })

  it.each([
    { name: 'missing', chunk: null },
    { name: 'oversized file', chunk: { data: Buffer.from('abc'), size: ALLOWED_MAX_FILE_BYTES + 1, eof: false } },
    { name: 'shrinking file', chunk: { data: Buffer.from('ab'), size: 2, eof: true } },
    { name: 'oversized chunk', chunk: { data: Buffer.from('abcd'), size: 4, eof: true } },
    { name: 'range past end', chunk: { data: Buffer.from('bc'), size: 3, eof: true }, setup: true },
    { name: 'wrong EOF', chunk: { data: Buffer.from('abc'), size: 3, eof: false } },
    { name: 'no progress', chunk: { data: Buffer.alloc(0), size: 3, eof: false } },
  ])('leaves the previous manifest intact on a $name read', async ({ chunk, setup }) => {
    const path = setup === true ? claude : project
    const fixture = transportFixture([fixtureFile(path, setup === true ? 'ab' : 'old')])
    const manager = managerFor(fixture, { chunkBytes: 3 })
    expect(await manager.ensureSessionSynced(hostId, claudeId)).toBe(true)
    const previous = await manifest()
    fixture.files.set(path, fixtureFile(path, 'new', { mtimeMs: 3 }))
    fixture.readChunk.mockResolvedValueOnce(chunk)
    expect(await manager.ensureSessionSynced(hostId, claudeId)).toBe(false)
    expect(manager.hosts()[0].status).toBe('offline')
    expect(await readdir(dirname(local(path)))).toEqual([path.split('/').at(-1)])
    await expect(manifest()).resolves.toEqual(previous)
  })

  it('checkpoints metadata and completed files even if later content fails', async () => {
    const paths = [project, workspace, metadata('claude', 'agent', claudeId).entry.relPath]
    const fixture = transportFixture([fixtureFile(project, '[]'), fixtureFile(workspace, '[]'), metadata('claude', 'agent', claudeId),
      fixtureFile(claude, 'transcript')])
    const changed = vi.fn(() => { throw new Error('Observer failed') })
    const manager = managerFor(fixture, { onChange: changed })
    fixture.readChunk.mockResolvedValueOnce({ data: Buffer.from('[]'), size: 2, eof: true }).mockResolvedValueOnce(null)
    expect(await manager.syncHost(hostId)).toBe(false)
    await expect(manifest()).resolves.toMatchObject({ files: { [project]: { syncedBytes: 2 } } })
    fixture.readChunk.mockImplementationOnce(async () => {
      await expect(manifest()).resolves.toMatchObject({ files: { [project]: { syncedBytes: 2 } } })
      return { data: Buffer.from('[]'), size: 2, eof: true }
    })
    fixture.dispose.mockRejectedValueOnce(new Error('Disposal failed'))
    expect(await manager.syncHost(hostId, { force: true })).toBe(false)
    await expect(manifest()).resolves.toMatchObject({ files: Object.fromEntries([...paths, claude].map(path => [path, { relPath: path }])) })
    expect(changed).toHaveBeenCalledTimes(2)
    fixture.listFiles.mockResolvedValueOnce(null)
    expect(await manager.syncHost(hostId, { force: true })).toBe(false)
    expect(fixture.dispose).toHaveBeenCalledTimes(3)
  })

  it('handles a staging file already removed during a failed transfer', async () => {
    const fixture = transportFixture([fixtureFile(project, '[]')])
    const manager = managerFor(fixture)
    fixture.readChunk.mockImplementationOnce(async () => {
      const parent = dirname(local(project))
      const [temporary] = await readdir(parent)
      expect(temporary).toMatch(/^projects\.json\..+\.tmp$/u)
      await unlink(join(parent, temporary))
      return null
    })
    expect(await manager.syncHost(hostId)).toBe(false)
    expect(await readdir(dirname(local(project)))).toEqual([])
  })

  it.each(['EIO', 'EEXIST'])('cleans up only its own staging file when copying fails with %s', async (code) => {
    const fixture = transportFixture([fixtureFile(claude, 'prefix')])
    const manager = managerFor(fixture)
    expect(await manager.ensureSessionSynced(hostId, claudeId)).toBe(true)
    fixture.files.set(claude, fixtureFile(claude, 'prefix and suffix'))
    vi.mocked(copyFile).mockImplementationOnce(async (_source, destination) => {
      await writeFile(destination, 'staging bytes')
      throw Object.assign(new Error('Copy failed'), { code })
    })
    fixture.readChunk.mockClear()
    expect(await manager.ensureSessionSynced(hostId, claudeId)).toBe(false)
    expect(fixture.readChunk).not.toHaveBeenCalled()
    await expect(readFile(local(claude), 'utf8')).resolves.toBe('prefix')
    const staging = (await readdir(dirname(local(claude)))).filter(name => name.endsWith('.tmp'))
    if (code === 'EEXIST') {
      expect(staging).toHaveLength(1)
      await expect(readFile(join(dirname(local(claude)), staging[0]), 'utf8')).resolves.toBe('staging bytes')
    } else expect(staging).toEqual([])
  })
})

describe('remote mirror scheduling', () => {
  it('coalesces callers and batches new priorities into one immediate follow-up', async () => {
    const fixture = transportFixture([
      fixtureFile(claude, 'first'), fixtureFile(otherClaude, 'second'), fixtureFile(codex, 'third', {}, 'thread'),
    ])
    const manager = managerFor(fixture)
    const probing = deferred<void>()
    const probe = deferred<NonNullable<Awaited<ReturnType<RemoteTransport['probe']>>>>()
    fixture.probe.mockImplementationOnce(() => {
      probing.release()
      return probe.promise
    })
    const first = manager.ensureSessionSynced(hostId, claudeId)
    await probing.promise
    expect(manager.hosts()[0].status).toBe('syncing')
    expect(manager.syncHost(hostId)).toBe(first)
    expect(manager.ensureSessionSynced(hostId, claudeId)).toBe(first)
    const second = manager.ensureSessionSynced(hostId, otherId)
    expect(manager.ensureSessionSynced(hostId, 'thread')).toBe(second)
    const controller = new AbortController()
    const joined = manager.ensureSessionSynced(hostId, 'thread', controller.signal)
    controller.abort()
    expect(await joined).toBe(false)
    expect(await manager.syncHost(hostId, { signal: controller.signal })).toBe(false)
    const waiting = manager.syncHost(hostId, { signal: new AbortController().signal })
    probe.release({})
    expect(await Promise.all([first, second, waiting])).toEqual([true, true, true])
    expect(fixture.factory).toHaveBeenCalledTimes(2)
    expect(fixture.dispose).toHaveBeenCalledTimes(2)
    expect(fixture.readChunk.mock.calls.map(([entry]) => entry.relPath)).toEqual([claude, otherClaude, codex])
  })

  it('detaches the initiating caller from a running pass that still has another waiter', async () => {
    const fixture = transportFixture([fixtureFile(project, '[]')])
    const manager = managerFor(fixture)
    const started = deferred<AbortSignal | undefined>()
    const probe = deferred<object>()
    fixture.probe.mockImplementationOnce((signal) => {
      started.release(signal)
      return probe.promise
    })
    const first = new AbortController()
    const detached = vi.fn()
    void manager.syncHost(hostId, { signal: first.signal }).then(detached)
    const passSignal = await started.promise
    const other = manager.syncHost(hostId, { signal: new AbortController().signal })
    first.abort()
    try {
      await vi.waitFor(() => expect(detached).toHaveBeenCalledExactlyOnceWith(false))
      expect(passSignal?.aborted).toBe(false)
    } finally {
      probe.release({})
    }
    expect(await other).toBe(true)
    expect(fixture.probe).toHaveBeenCalledOnce()
    await expect(readFile(local(project), 'utf8')).resolves.toBe('[]')
  })

  it('keeps queued priorities when the initiating caller aborts and another caller is waiting', async () => {
    const fixture = transportFixture([fixtureFile(claude, 'first'), fixtureFile(otherClaude, 'second')])
    const manager = managerFor(fixture)
    const probe = deferred<object>()
    fixture.probe.mockReturnValueOnce(probe.promise)
    const running = manager.syncHost(hostId)
    const first = new AbortController()
    const detached = vi.fn()
    void manager.ensureSessionSynced(hostId, claudeId, first.signal).then(detached)
    const other = manager.ensureSessionSynced(hostId, otherId, new AbortController().signal)
    first.abort()
    try {
      await vi.waitFor(() => expect(detached).toHaveBeenCalledExactlyOnceWith(false))
    } finally {
      probe.release({})
    }
    expect(await Promise.all([running, other])).toEqual([true, true])
    expect(fixture.probe).toHaveBeenCalledTimes(2)
    await expect(readFile(local(claude), 'utf8')).resolves.toBe('first')
    await expect(readFile(local(otherClaude), 'utf8')).resolves.toBe('second')
  })

  it('replaces canceled running and queued passes without overlapping transports', async () => {
    const fixture = transportFixture([fixtureFile(claude, 'first'), fixtureFile(otherClaude, 'second')])
    const manager = managerFor(fixture)
    const probe = deferred<object>()
    const started = deferred<AbortSignal | undefined>()
    fixture.probe.mockImplementationOnce((signal) => {
      started.release(signal)
      return probe.promise
    })
    const running = new AbortController()
    const queued = new AbortController()
    const first = manager.ensureSessionSynced(hostId, claudeId, running.signal)
    const passSignal = await started.promise
    const second = manager.ensureSessionSynced(hostId, otherId, queued.signal)
    running.abort()
    queued.abort()
    const replacement = manager.ensureSessionSynced(hostId, claudeId)
    try {
      expect(passSignal?.aborted).toBe(true)
      expect(fixture.probe).toHaveBeenCalledOnce()
    } finally {
      probe.release({})
    }
    expect(await Promise.all([first, second, replacement])).toEqual([false, false, true])
    expect(fixture.probe).toHaveBeenCalledTimes(2)
    expect(fixture.dispose).toHaveBeenCalledTimes(2)
    await expect(readFile(local(claude), 'utf8')).resolves.toBe('first')
    await assertMissing(otherClaude)
  })

  it('settles signal-bound callers and releases the pass when the injected clock throws', async () => {
    const fixture = transportFixture()
    const clock = vi.fn(() => now)
    const unavailable = () => { throw new Error('Clock unavailable') }
    clock.mockImplementationOnce(unavailable).mockImplementationOnce(unavailable)
    const manager = managerFor(fixture, { now: clock })
    expect(await manager.syncHost(hostId, { force: true, signal: new AbortController().signal })).toBe(false)
    expect(await manager.syncHost(hostId, { force: true })).toBe(true)
    expect(fixture.dispose).toHaveBeenCalledTimes(2)
  })

  it('applies capped offline backoff, forces retries and resets it after recovery', async () => {
    const fixture = transportFixture([fixtureFile(project, '[]')])
    const manager = managerFor(fixture)
    expect(await manager.syncHost(hostId)).toBe(true)
    const lastSyncAt = now
    fixture.probe.mockResolvedValue(null)
    for (const interval of [30_000, 60_000, 120_000, 240_000, 300_000, 300_000]) {
      expect(await manager.syncHost(hostId)).toBe(false)
      const probeCalls = fixture.probe.mock.calls.length
      now += interval - 1
      expect(await manager.syncHost(hostId)).toBe(false)
      expect(fixture.probe).toHaveBeenCalledTimes(probeCalls)
      now++
    }
    expect(manager.hosts()).toMatchObject([{ status: 'offline', lastSyncAt }])
    await expect(readFile(local(project), 'utf8')).resolves.toBe('[]')
    expect(await manager.syncHost(hostId)).toBe(false)
    fixture.probe.mockResolvedValueOnce({})
    expect(await manager.ensureSessionSynced(hostId, claudeId)).toBe(true)
    expect(await manager.syncHost(hostId)).toBe(false)
    const probeCalls = fixture.probe.mock.calls.length
    now += 30_000
    expect(await manager.syncHost(hostId)).toBe(false)
    expect(fixture.probe).toHaveBeenCalledTimes(probeCalls + 1)
    expect(fixture.dispose).toHaveBeenCalledTimes(probeCalls + 1)
  })

  it('uses two host slots and stops admitting work when syncAll is aborted', async () => {
    const fixtures = Array.from({ length: 3 }, () => transportFixture())
    const specs = fixtures.map((_, index) => ({ ...remote, id: `lab-${index}` }))
    const transportFactory = vi.fn<(spec: RemotePaseoSpec) => RemoteTransport>().mockImplementation(spec => fixtures[Number(spec.id.at(-1))])
    const manager = managerFor(fixtures[0], { transportFactory }, specs)
    const probes = fixtures.map((fixture) => {
      const pending = deferred<Awaited<ReturnType<RemoteTransport['probe']>>>()
      fixture.probe.mockReturnValueOnce(pending.promise)
      return pending
    })
    const controller = new AbortController()
    const all = manager.syncAll({ signal: controller.signal })
    await vi.waitFor(() => expect(transportFactory).toHaveBeenCalledTimes(2))
    expect(fixtures[2].probe).not.toHaveBeenCalled()
    probes[0].release({})
    await vi.waitFor(() => expect(fixtures[2].probe).toHaveBeenCalledOnce())
    probes[1].release({})
    probes[2].release({})
    await all
    expect(manager.hosts().map(host => host.status)).toEqual(['ready', 'ready', 'ready'])
    controller.abort()
    await manager.syncAll({ signal: controller.signal })
    expect(transportFactory).toHaveBeenCalledTimes(3)
  })

  it('resets backoff and avoids appending bytes from the previous connection', async () => {
    const fixture = transportFixture([fixtureFile(claude, 'old')])
    const manager = managerFor(fixture)
    expect(await manager.ensureSessionSynced(hostId, claudeId)).toBe(true)
    fixture.probe.mockResolvedValueOnce(null)
    expect(await manager.syncHost(hostId)).toBe(false)
    manager.configure([remote])
    expect(manager.hosts()[0].label).toBe('remote-machine')
    manager.configure([custom])
    expect(manager.hosts()[0].label).toBe(custom.label)
    expect(await manager.syncHost(hostId)).toBe(false)
    const changed = { ...remote, endpoint: 'me@new.test', label: 'new.test' }
    manager.configure([changed])
    fixture.probe.mockResolvedValueOnce(null)
    expect(await manager.syncHost(hostId, { prioritySessionIds: [claudeId] })).toBe(false)
    expect(fixture.factory).toHaveBeenLastCalledWith(changed)
    expect(manager.hosts()).toEqual([{ hostId, label: 'new.test', transport: 'ssh', status: 'offline' }])
    await expect(readFile(local(claude), 'utf8')).resolves.toBe('old')
    fixture.readChunk.mockClear()
    fixture.files.set(claude, fixtureFile(claude, 'new log'))
    now++
    expect(await manager.ensureSessionSynced(hostId, claudeId)).toBe(true)
    expect(manager.hosts()[0].lastSyncAt).toBe(now)
    expect(fixture.readChunk.mock.calls.map(([, offset]) => offset)).toEqual([0])
    await expect(readFile(local(claude), 'utf8')).resolves.toBe('new log')
  })

  it('aborts removed hosts and awaits transport cleanup before reuse or disposal', async () => {
    const fixture = transportFixture([fixtureFile(project, '[]')])
    const manager = managerFor(fixture)
    await writeLocal(local('unrelated', 'elsewhere'), 'preserved')
    const probeStarted = deferred<AbortSignal | undefined>()
    const probe = deferred<null>()
    fixture.probe.mockImplementationOnce((signal) => {
      probeStarted.release(signal)
      return probe.promise
    })
    const cleanup = deferred<void>()
    fixture.dispose.mockReturnValueOnce(cleanup.promise)
    const running = manager.syncHost(hostId)
    const signal = await probeStarted.promise
    const queued = manager.ensureSessionSynced(hostId, 'queued')
    manager.configure([])
    expect(signal?.aborted).toBe(true)
    expect(manager.hosts()).toEqual([])
    probe.release(null)
    manager.configure([remote])
    const next = manager.syncHost(hostId)
    const disposed = vi.fn()
    const disposal = manager.dispose().then(disposed)
    expect(await manager.syncHost(hostId)).toBe(false)
    await vi.waitFor(() => expect(fixture.dispose).toHaveBeenCalledOnce())
    expect(disposed).not.toHaveBeenCalled()
    expect(fixture.factory).toHaveBeenCalledOnce()
    cleanup.release()
    expect(await Promise.all([running, queued, next])).toEqual([false, false, false])
    await disposal
    expect(disposed).toHaveBeenCalledOnce()
    manager.configure([remote])
    expect(manager.hosts()).toEqual([])
    await expect(readFile(local('unrelated', 'elsewhere'), 'utf8')).resolves.toBe('preserved')
  })
})

describe('remote mirror retention and path safety', () => {
  it('evicts the oldest untouched transcript and persists explicit touches across restarts', async () => {
    const fixture = transportFixture([fixtureFile(project, '[]'), fixtureFile(claude, 'aaa'), fixtureFile(otherClaude, 'bbb'),
      fixtureFile(codex, 'cccc', {}, 'thread')])
    const manager = managerFor(fixture, { maxBytesPerHost: 9 })
    expect(await manager.ensureSessionSynced(hostId, claudeId)).toBe(true)
    now++
    expect(await manager.ensureSessionSynced(hostId, otherId)).toBe(true)
    now++
    manager.touch(hostId, claude)
    manager.touch(hostId, 'missing')
    manager.touch('unknown', claude)
    expect(await manager.syncHost(hostId)).toBe(true)
    await manager.dispose()

    const changed = vi.fn()
    const restored = managerFor(fixture, { maxBytesPerHost: 9, onChange: changed })
    now++
    expect(await restored.ensureSessionSynced(hostId, 'thread')).toBe(true)
    await expect(readFile(local(claude), 'utf8')).resolves.toBe('aaa')
    await expect(readFile(local(codex), 'utf8')).resolves.toBe('cccc')
    await expect(readFile(local(project), 'utf8')).resolves.toBe('[]')
    await assertMissing(otherClaude)
    await expect(manifest()).resolves.not.toMatchObject({ files: { [otherClaude]: expect.anything() } })
    expect(changed).toHaveBeenCalledExactlyOnceWith(hostId)
  })

  it('keeps metadata and all current-pass files even when they exceed the disk budget', async () => {
    const fixture = transportFixture([fixtureFile(project, '[]'), fixtureFile(claude, 'aaa'), metadata('claude', 'agent', claudeId)])
    const manager = managerFor(fixture, { maxBytesPerHost: 1 })
    expect(await manager.syncHost(hostId)).toBe(true)
    fixture.files.delete(project)
    fixture.readChunk.mockClear()
    expect(await manager.syncHost(hostId)).toBe(true)
    expect(fixture.readChunk).not.toHaveBeenCalled()
    await expect(readFile(local(project), 'utf8')).resolves.toBe('[]')
    await expect(readFile(local(claude), 'utf8')).resolves.toBe('aaa')
  })

  it('retains unsafe eviction targets and forgets missing files and folders while reclaiming space', async () => {
    const missing = 'codex/sessions/2026/12/05/rollout-missing.jsonl'
    const fixture = transportFixture([fixtureFile(project, '[]'), fixtureFile(claude, 'aaa'), fixtureFile(child, 'child log'),
      fixtureFile(otherClaude, 'bbb'), fixtureFile(codex, 'cccc', {}, 'thread'), fixtureFile(otherCodex, 'other', {}, 'other-thread'),
      fixtureFile(missing, 'missing', {}, 'missing-folder')])
    const manager = managerFor(fixture)
    expect(await manager.syncHost(hostId, { prioritySessionIds: [claudeId, otherId, 'thread', 'other-thread', 'missing-folder'] })).toBe(true)
    await manager.dispose()
    const outside = join(directory, 'outside')
    await writeLocal(outside, 'outside')
    await rm(dirname(local(child)), { recursive: true })
    await symlink(directory, dirname(local(child)), 'junction')
    await unlink(local(otherClaude))
    await symlink(outside, local(otherClaude), 'file')
    await unlink(local(codex))
    await rm(dirname(local(missing)), { recursive: true })
    const restored = managerFor(fixture, { maxBytesPerHost: 1 })
    expect(await restored.syncHost(hostId)).toBe(true)
    await expect(readFile(outside, 'utf8')).resolves.toBe('outside')
    await assertMissing(claude)
    await assertMissing(otherCodex)
    const expected = { [project]: expect.anything(), [child]: expect.anything(), [otherClaude]: expect.anything() }
    await expect(manifest()).resolves.toEqual(expect.objectContaining({ files: expected }))
  })

  it('rejects traversal, nonallowed paths, symlinked parents and symlink or hard-link destinations', async () => {
    const outside = join(directory, 'outside.json')
    const outsideDirectory = join(directory, 'outside-dir')
    await writeLocal(outside, 'outside')
    await mkdir(outsideDirectory)
    const rows = [fixtureFile(project, '[]'), fixtureFile(workspace, '[]'), metadata('claude', 'agent', claudeId), fixtureFile(claude, 'log'),
      fixtureFile('paseo/../../../outside.json', 'incorrect'), fixtureFile('paseo/projects/config.json', 'incorrect')]
    await mkdir(dirname(local(project)), { recursive: true })
    await symlink(outside, local(project), 'file')
    await link(outside, local(workspace))
    await mkdir(dirname(local('paseo/agents/repo')), { recursive: true })
    await symlink(outsideDirectory, local('paseo/agents/repo'), 'junction')
    const fixture = transportFixture(rows)
    const manager = managerFor(fixture)
    expect(await manager.syncHost(hostId)).toBe(true)
    expect(fixture.readChunk).not.toHaveBeenCalled()
    await expect(readFile(outside, 'utf8')).resolves.toBe('outside')
    expect(await readdir(outsideDirectory)).toEqual([])
  })

  it.each(['base', 'host', 'manifest'])('refuses the symlinked %s', async (part) => {
    const outside = join(directory, 'outside')
    const target = part === 'base' ? root : part === 'host' ? local('') : local('manifest.json')
    await mkdir(dirname(target), { recursive: true })
    if (part === 'manifest') await writeFile(outside, '{}')
    else await mkdir(outside)
    await symlink(outside, target, part === 'manifest' ? 'file' : 'junction')
    const fixture = transportFixture([fixtureFile(project, '[]')])
    const manager = managerFor(fixture)
    expect(await manager.syncHost(hostId)).toBe(false)
    if (part === 'manifest') await expect(readFile(outside, 'utf8')).resolves.toBe('{}')
    else expect(await readdir(outside)).toEqual([])
    expect(fixture.dispose).toHaveBeenCalledOnce()
  })

  it.each(['listing', 'cleanup'])('refuses a host directory replaced during %s', async (when) => {
    const fixture = transportFixture([fixtureFile(project, '[]')])
    const outside = join(directory, 'outside')
    await mkdir(outside)
    const replace = async () => {
      await rename(local(''), join(root, 'previous'))
      await symlink(outside, local(''), 'junction')
    }
    if (when === 'listing') {
      fixture.listFiles.mockImplementationOnce(async () => {
        await replace()
        return [fixtureFile(project, '[]').entry]
      })
    } else fixture.dispose.mockImplementationOnce(replace)
    const manager = managerFor(fixture)
    expect(await manager.syncHost(hostId)).toBe(false)
    expect(await readdir(outside)).toEqual([])
  })

  it('surfaces filesystem failures other than a missing path', async () => {
    const fixture = transportFixture([fixtureFile(`paseo/agents/group/${'x'.repeat(300)}.json`, '{}')])
    const manager = managerFor(fixture)
    expect(await manager.syncHost(hostId)).toBe(false)
    expect(fixture.readChunk).not.toHaveBeenCalled()
    expect(fixture.dispose).toHaveBeenCalledOnce()
  })

  it.each(['{incomplete', '[]', '{"version":2}', '{"version":1,"hostId":"wrong"}', '{"version":1,"hostId":"lab","files":[]}'])
    ('preserves an unusable manifest while offline and rebuilds it after a successful transfer (%s)', async (invalid) => {
      const fixture = transportFixture([fixtureFile(project, '[]')])
      await writeLocal(local('manifest.json'), invalid)
      const manager = managerFor(fixture)
      fixture.probe.mockResolvedValueOnce(null)
      expect(await manager.syncHost(hostId)).toBe(false)
      await expect(readFile(local('manifest.json'), 'utf8')).resolves.toBe(invalid)
      expect(await manager.syncHost(hostId, { force: true })).toBe(true)
      await expect(manifest()).resolves.toMatchObject({ hostId, version: 1, files: { [project]: { syncedBytes: 2 } } })
    })

  it('keeps valid manifest entries and rejects malformed entries without trusting their paths', async () => {
    const fixture = transportFixture([fixtureFile(project, '[]')])
    const manager = managerFor(fixture)
    expect(await manager.syncHost(hostId)).toBe(true)
    await manager.dispose()
    const valid = { ...fixtureFile(project, '[]').entry, syncedBytes: 2, lastAccessedAt: now }
    const invalidRows = [null, valid, { absPath: 5 }, { absPath: '' }, { size: -1 }, { size: 1.5 }, { mtimeMs: 'now' },
      { ino: -1 }, { syncedBytes: '2' }, { syncedBytes: 3 }, { lastAccessedAt: 'now' }]
    const files = Object.fromEntries(invalidRows.map((row, index) => {
      const relPath = `paseo/agents/group/row-${index}.json`
      return [relPath, index < 2 ? row : { ...valid, relPath, ...row }]
    }))
    await writeLocal(local('manifest.json'), JSON.stringify({
      version: 1, hostId, files: { [project]: valid, ...files, 'paseo/../outside': { ...valid, relPath: 'paseo/../outside' } },
    }))
    fixture.readChunk.mockClear()
    const restarted = managerFor(fixture)
    expect(await restarted.syncHost(hostId)).toBe(true)
    expect(fixture.readChunk).not.toHaveBeenCalled()
    await expect(manifest()).resolves.toMatchObject({ files: { [project]: valid } })
    await expect(manifest()).resolves.not.toMatchObject({ files: { 'paseo/agents/group/row-0.json': expect.anything() } })
  })

  it('rebuilds when the manifest changes between lstat and open', async () => {
    const fixture = transportFixture([fixtureFile(project, '[]')])
    const first = managerFor(fixture)
    expect(await first.syncHost(hostId)).toBe(true)
    await first.dispose()
    const path = local('manifest.json')
    const previous = await readFile(path, 'utf8')
    await writeFile(`${path}.replacement`, previous)
    const native = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      expect(args[0]).toBe(path)
      await rename(`${path}.replacement`, path)
      return native.open(...args)
    })
    fixture.readChunk.mockClear()
    const manager = managerFor(fixture)
    expect(await manager.syncHost(hostId)).toBe(true)
    expect(fixture.readChunk).toHaveBeenCalledOnce()
    await expect(manifest()).resolves.toEqual(JSON.parse(previous))
  })

  it('suppresses a restored label notification when disposed during manifest loading', async () => {
    const path = local('manifest.json')
    await writeLocal(path, JSON.stringify({ version: 1, hostId, label: 'Restored label', files: {} }))
    const native = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    const loading = deferred<void>()
    const resume = deferred<void>()
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      expect(args[0]).toBe(path)
      loading.release()
      await resume.promise
      return native.open(...args)
    })
    const onProgress = vi.fn()
    const manager = managerFor(transportFixture(), { onProgress })
    await loading.promise
    const disposing = manager.dispose()
    resume.release()
    await disposing
    expect(onProgress).not.toHaveBeenCalled()
  })

  it('restores and appends a transcript without optional filesystem flags', async () => {
    const fixture = transportFixture([fixtureFile(claude, 'prefix')])
    const first = managerFor(fixture)
    expect(await first.ensureSessionSynced(hostId, claudeId)).toBe(true)
    await first.dispose()
    fixture.readChunk.mockClear()
    fixture.files.set(claude, fixtureFile(claude, 'prefix and suffix'))
    vi.resetModules()
    vi.doMock('node:fs', async (importOriginal) => {
      const fs = await importOriginal<typeof import('node:fs')>()
      const constants = { ...fs.constants }
      Reflect.deleteProperty(constants, 'O_NOFOLLOW')
      Reflect.deleteProperty(constants, 'O_NONBLOCK')
      return { ...fs, constants }
    })
    try {
      const { createRemoteMirrorManager } = await import('../../src/host/external/remoteMirror')
      const manager = createRemoteMirrorManager({ rootDir: root, transportFactory: fixture.factory })
      managers.add(manager)
      manager.configure([remote])
      expect(await manager.ensureSessionSynced(hostId, claudeId)).toBe(true)
      expect(fixture.readChunk.mock.calls.map(([, offset]) => offset)).toEqual([6])
      await expect(readFile(local(claude), 'utf8')).resolves.toBe('prefix and suffix')
    } finally {
      vi.doUnmock('node:fs')
      vi.resetModules()
    }
  })
})
