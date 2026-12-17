import { randomUUID } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { copyFile, lstat, mkdir, open, rename, unlink, type FileHandle } from 'node:fs/promises'
import { join, posix, resolve, sep } from 'node:path'
import { asPlainObject, stringOf } from '../../shared/decode'
import { isRemoteHostId, parseExternalSessionId, type RemoteHostSummary, type RemoteSyncPhase } from '../../shared/external'
import { storagePathOf } from '../storage'
import { createPaseoAdapter } from './paseo'
import { redactRemoteEndpoint } from './remoteConfig'
import { ALLOWED_MAX_FILE_BYTES, createRemoteTransport, isAllowedRemoteRelPath } from './remoteTransport'
import type { RemoteFileEntry, RemotePaseoSpec, RemoteRootGroup, RemoteTransport } from './remoteTypes'
import type { DiscoveredCatalogEdge } from './topology'

interface MirrorManifestFile extends RemoteFileEntry {
  syncedBytes: number
  lastAccessedAt: number
}

interface MirrorManifest {
  version: 1
  hostId: string
  label?: string
  lastSyncAt?: number
  files: Record<string, MirrorManifestFile>
}

interface MirrorRoots {
  hostId: string
  label: string
  root: string
  paseo: string
  claude: string
  codex: string
  antigravity: string
}

interface MirrorOptions {
  rootDir?: string
  maxBytesPerHost?: number
  chunkBytes?: number
  transportFactory?: (spec: RemotePaseoSpec) => RemoteTransport
  now?: () => number
  onChange?: (hostId: string) => void
  onProgress?: (hostId: string) => void
  catalogEdges?: () => Promise<readonly DiscoveredCatalogEdge[]>
}

interface SyncOptions {
  force?: boolean
  signal?: AbortSignal
}

interface HostSyncOptions extends SyncOptions {
  prioritySessionIds?: readonly string[]
}

interface SyncPass {
  controller: AbortController
  priority: Set<string>
  result: Promise<boolean>
  unbounded: boolean
  waiters: Set<(result: boolean) => void>
}

interface HostState {
  spec: RemotePaseoSpec
  roots: MirrorRoots
  controller: AbortController
  signal: AbortSignal
  manifest: MirrorManifest
  loaded: Promise<void>
  status: RemoteHostSummary['status']
  phase?: RemoteSyncPhase
  syncedFiles?: number
  totalFiles?: number
  retryAt: number
  backoff: number
  running: SyncPass | null
  queued: SyncPass | null
  urgent: Set<string>
  urgentWaiters: Map<string, Set<(ok: boolean) => void>>
  activeDownload?: { ids: ReadonlySet<string>; syncedBytes: number; totalBytes: number }
}

interface SyncProgress {
  touched: Set<string>
  changed: boolean
  dirty: boolean
}

const MIN_BACKOFF_MS = 30_000
const MAX_BACKOFF_MS = 300_000
const PROGRESS_INTERVAL_MS = 250
const optionalFlags: Partial<Pick<typeof constants, 'O_NOFOLLOW' | 'O_NONBLOCK'>> = constants
const READ_FLAGS = constants.O_RDONLY | (optionalFlags.O_NOFOLLOW ?? 0) | (optionalFlags.O_NONBLOCK ?? 0)
const APPEND_FLAGS = constants.O_WRONLY | constants.O_APPEND | (optionalFlags.O_NOFOLLOW ?? 0)

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function nonnegativeInteger(value: unknown): value is number {
  return finiteNumber(value) && Number.isInteger(value) && value >= 0
}

function byteCount(value: unknown): value is number {
  return nonnegativeInteger(value) && value <= ALLOWED_MAX_FILE_BYTES
}

function manifestFile(path: string, value: unknown): MirrorManifestFile | null {
  const row = asPlainObject(value)
  if (row === null || row.relPath !== path || !isAllowedRemoteRelPath(path)) return null
  const { absPath, size, mtimeMs, ino, syncedBytes, lastAccessedAt } = row
  if (typeof absPath !== 'string' || absPath === '' || !byteCount(size) || !finiteNumber(mtimeMs) || !nonnegativeInteger(ino)
    || !byteCount(syncedBytes) || syncedBytes > size || !finiteNumber(lastAccessedAt)) return null
  return { relPath: path, absPath, size, mtimeMs, ino, syncedBytes, lastAccessedAt }
}

async function statIfPresent(path: string): Promise<Stats | null> {
  try {
    return await lstat(path)
  } catch (error) {
    if (asPlainObject(error)?.code === 'ENOENT') return null
    throw error
  }
}

async function directory(path: string, create: boolean): Promise<boolean | null> {
  const info = await statIfPresent(path)
  if (info !== null) return info.isDirectory()
  if (!create) return null
  await mkdir(path, { recursive: true, mode: 0o700 })
  return (await lstat(path)).isDirectory()
}

async function readManifest(root: string, hostId: string): Promise<MirrorManifest | null> {
  const path = join(root, 'manifest.json')
  const info = await statIfPresent(path)
  if (info === null || !info.isFile() || info.nlink !== 1) return null
  const file = await open(path, READ_FLAGS)
  try {
    const opened = await file.stat()
    if (opened.dev !== info.dev || opened.ino !== info.ino || opened.nlink !== 1 || opened.size !== info.size) return null
    const value: unknown = JSON.parse(await file.readFile('utf8'))
    const row = asPlainObject(value)
    if (row?.version !== 1 || row.hostId !== hostId) return null
    const rows = asPlainObject(row.files)
    if (rows === null) return null
    const files: MirrorManifest['files'] = {}
    for (const [relPath, value] of Object.entries(rows)) {
      const entry = manifestFile(relPath, value)
      if (entry !== null) files[relPath] = entry
    }
    const label = stringOf(row.label)
    const lastSyncAt = row.lastSyncAt
    return { version: 1, hostId, files, ...(label === undefined ? {} : { label }), ...(finiteNumber(lastSyncAt) ? { lastSyncAt } : {}) }
  } finally {
    await file.close()
  }
}

async function writeAtomically(path: string, signal: AbortSignal, write: (file: FileHandle) => Promise<void>, append = false) {
  signal.throwIfAborted()
  const temporary = `${path}.${randomUUID()}.tmp`
  let staged = false
  try {
    if (append) {
      await copyFile(path, temporary, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
      staged = true
    }
    const file = await open(temporary, append ? APPEND_FLAGS : 'wx', 0o600)
    staged = true
    try {
      await write(file)
    } finally {
      await file.close()
    }
    signal.throwIfAborted()
    await rename(temporary, path)
  } catch (error) {
    if (staged || asPlainObject(error)?.code !== 'EEXIST') await unlink(temporary).catch(() => null)
    throw error
  }
}

async function download(
  file: FileHandle, transport: RemoteTransport, entry: RemoteFileEntry, offset: number, chunkBytes: number, signal: AbortSignal,
  onChunk?: (syncedBytes: number, totalBytes: number) => void,
): Promise<number> {
  let size = entry.size
  while (true) {
    signal.throwIfAborted()
    const chunk = await transport.readChunk(entry, offset, chunkBytes, signal)
    signal.throwIfAborted()
    if (chunk === null || !byteCount(chunk.size) || chunk.size < size || chunk.data.length > chunkBytes) {
      throw new Error('Remote mirror file changed or could not be read')
    }
    size = chunk.size
    const end = offset + chunk.data.length
    if (end > size || chunk.eof !== (end === size) || (end === offset && !chunk.eof)) {
      throw new Error('Invalid remote mirror chunk range')
    }
    await file.writeFile(chunk.data)
    offset = end
    onChunk?.(offset, size)
    if (chunk.eof) return size
  }
}

function matchesTranscript(path: string, ids: ReadonlySet<string>): boolean {
  const parts = path.split('/')
  if (parts[0] === 'antigravity') return ids.has(parts[2])
  return ids.has(posix.basename(path, '.jsonl')) || (parts[4] === 'subagents' && ids.has(parts[3]))
}

const PASEO_PREFIXES: readonly RemoteRootGroup[] = ['paseo']
const TRANSCRIPT_PREFIXES: readonly RemoteRootGroup[] = ['claude', 'codex', 'antigravity']
const CODEX_PREFIXES: readonly RemoteRootGroup[] = ['codex']

async function listFiles(
  transport: RemoteTransport,
  signal: AbortSignal,
  prefixes: readonly RemoteRootGroup[],
  ids?: ReadonlySet<string>,
) {
  signal.throwIfAborted()
  const entries = await transport.listFiles({ prefixes, ...(ids === undefined ? {} : { sessionIds: ids }) }, signal)
  signal.throwIfAborted()
  if (entries === null) throw new Error('Remote mirror listing failed')
  return entries
}

async function selectTranscripts(
  host: HostState,
  transport: RemoteTransport,
  entries: readonly RemoteFileEntry[],
  priority: ReadonlySet<string>,
  signal: AbortSignal,
  catalogEdges?: () => Promise<readonly DiscoveredCatalogEdge[]>,
): Promise<RemoteFileEntry[]> {
  const { nodes } = await createPaseoAdapter().discoverTopology({ root: host.roots.paseo })
  const referenced = { claude: new Set<string>(), codex: new Set<string>(), antigravity: new Set<string>(), dsh: new Set<string>() }
  for (const { targetRef } of nodes) {
    if (targetRef !== undefined) referenced[targetRef.harness].add(targetRef.nativeSessionId)
  }
  if (catalogEdges !== undefined) {
    for (const { childId } of await catalogEdges().catch(() => [])) {
      const parsed = parseExternalSessionId(childId)
      if (parsed !== null && parsed.hostId === host.spec.id && parsed.source !== 'paseo') {
        referenced[parsed.source].add(parsed.nativeId)
      }
    }
    signal.throwIfAborted()
  }
  const selected = new Map<string, { entry: RemoteFileEntry; priority: boolean }>()
  for (const entry of entries) {
    const path = entry.relPath
    const harness = path.startsWith('claude/') ? 'claude' : 'antigravity'
    if (!path.startsWith('claude/') && !path.startsWith('antigravity/')) continue
    const urgent = matchesTranscript(path, priority)
    if (urgent || matchesTranscript(path, referenced[harness])) selected.set(path, { entry, priority: urgent })
  }
  const codexReferences = referenced.codex
  if ((codexReferences.size > 0 || priority.size > 0) && entries.some(entry => entry.relPath.startsWith('codex/'))) {
    const addCodex = async (ids: ReadonlySet<string>, urgent: boolean) => {
      for (const entry of await listFiles(transport, signal, CODEX_PREFIXES, ids)) {
        if (entry.relPath.startsWith('codex/')) selected.set(entry.relPath, { entry, priority: urgent })
      }
    }
    for (const id of priority) codexReferences.delete(id)
    if (codexReferences.size > 0) await addCodex(codexReferences, false)
    if (priority.size > 0) await addCodex(priority, true)
  }
  return [...selected.values()]
    .sort((a, b) => Number(b.priority) - Number(a.priority)
      || Number(a.entry.relPath.endsWith('/transcript_full.jsonl')) - Number(b.entry.relPath.endsWith('/transcript_full.jsonl'))
      || b.entry.mtimeMs - a.entry.mtimeMs)
    .map(({ entry }) => entry)
}

function waitForPass(pass: SyncPass, signal?: AbortSignal): Promise<boolean> {
  if (signal === undefined) {
    pass.unbounded = true
    return pass.result
  }
  return new Promise((resolve) => {
    const finish = (result: boolean) => {
      signal.removeEventListener('abort', abort)
      pass.waiters.delete(finish)
      resolve(result)
    }
    const abort = () => {
      finish(false)
      if (!pass.unbounded && pass.waiters.size === 0) pass.controller.abort()
    }
    pass.waiters.add(finish)
    signal.addEventListener('abort', abort, { once: true })
  })
}

export class RemoteMirrorManager {
  readonly #base: string
  readonly #maxBytes: number
  readonly #chunkBytes: number
  readonly #transportFactory: (spec: RemotePaseoSpec) => RemoteTransport
  readonly #now: () => number
  readonly #onChange: MirrorOptions['onChange']
  readonly #onProgress: MirrorOptions['onProgress']
  readonly #catalogEdges: MirrorOptions['catalogEdges']
  readonly #hosts = new Map<string, HostState>()
  readonly #pending = new Map<string, Promise<boolean>>()
  readonly #lifetime = new AbortController()

  constructor(options: MirrorOptions = {}) {
    this.#base = resolve(options.rootDir ?? storagePathOf('remote-paseo'))
    this.#maxBytes = options.maxBytesPerHost ?? 512 * 1024 * 1024
    this.#chunkBytes = options.chunkBytes ?? 1024 * 1024
    this.#transportFactory = options.transportFactory ?? createRemoteTransport
    this.#now = options.now ?? Date.now
    this.#onChange = options.onChange
    this.#onProgress = options.onProgress
    this.#catalogEdges = options.catalogEdges
  }

  configure(specs: readonly RemotePaseoSpec[]): void {
    if (this.#lifetime.signal.aborted) return
    const configured = new Set<string>()
    for (const spec of specs) {
      if (!isRemoteHostId(spec.id)) continue
      configured.add(spec.id)
      const host = this.#hosts.get(spec.id)
      if (host !== undefined && host.spec.endpoint === spec.endpoint
        && host.spec.sshTarget === spec.sshTarget && host.spec.transport === spec.transport) {
        if (host.spec.label !== spec.label) host.roots.label = spec.label
        host.spec = spec
        continue
      }
      host?.controller.abort()
      if (host !== undefined) this.#failAllUrgent(host)
      this.#hosts.set(spec.id, this.#createHost(spec, host !== undefined))
    }
    for (const [id, host] of this.#hosts) {
      if (configured.has(id)) continue
      host.controller.abort()
      this.#failAllUrgent(host)
      this.#hosts.delete(id)
    }
  }

  #createHost(spec: RemotePaseoSpec, invalidate: boolean): HostState {
    const root = join(this.#base, spec.id)
    const controller = new AbortController()
    const roots: MirrorRoots = {
      hostId: spec.id,
      label: spec.label,
      root,
      paseo: join(root, 'paseo'),
      claude: join(root, 'claude', 'projects'),
      codex: join(root, 'codex'),
      antigravity: join(root, 'antigravity', 'brain'),
    }
    const host: HostState = {
      spec,
      roots,
      controller,
      signal: AbortSignal.any([controller.signal, this.#lifetime.signal]),
      manifest: { version: 1, hostId: spec.id, files: {} },
      loaded: Promise.resolve(),
      status: 'idle',
      retryAt: 0,
      backoff: 0,
      running: null,
      queued: null,
      urgent: new Set(),
      urgentWaiters: new Map(),
    }
    host.loaded = this.#load(host, invalidate, this.#pending.get(spec.id)).catch(() => {})
    return host
  }

  async #load(host: HostState, invalidate: boolean, previous: Promise<boolean> | undefined): Promise<void> {
    await previous
    if (host.signal.aborted || !(await this.#hostDirectory(host, false))) return
    const manifest = await readManifest(host.roots.root, host.spec.id)
    if (manifest === null) return
    host.manifest = manifest
    if (invalidate) {
      delete manifest.lastSyncAt
      for (const file of Object.values(manifest.files)) file.syncedBytes = 0
    } else if (manifest.label !== undefined && host.spec.label === redactRemoteEndpoint(host.spec.endpoint)
      && host.roots.label !== manifest.label) {
      host.roots.label = manifest.label
      this.#notify(host.spec.id, this.#onProgress)
    }
  }

  hosts(): RemoteHostSummary[] {
    return [...this.#hosts.values()].map(({ spec, roots, status, phase, syncedFiles, totalFiles, manifest: { lastSyncAt } }) => ({
      hostId: spec.id,
      label: roots.label,
      transport: spec.transport,
      status,
      ...(lastSyncAt === undefined ? {} : { lastSyncAt }),
      ...(phase === undefined ? {} : { phase }),
      ...(syncedFiles === undefined ? {} : { syncedFiles }),
      ...(totalFiles === undefined ? {} : { totalFiles }),
    }))
  }

  mirrorRoots(hostId: string): MirrorRoots | undefined {
    const host = this.#hosts.get(hostId)
    if (host !== undefined) return { ...host.roots }
  }

  syncHost(hostId: string, options?: HostSyncOptions): Promise<boolean> {
    const host = this.#hosts.get(hostId)
    const signal = options?.signal
    if (host === undefined || host.signal.aborted || signal?.aborted) return Promise.resolve(false)
    const priority = new Set(options?.prioritySessionIds)
    const running = host.running
    if (running !== null && !running.controller.signal.aborted && [...priority].every(id => running.priority.has(id))) {
      return waitForPass(running, signal)
    }
    const queued = host.queued
    if (queued !== null && !queued.controller.signal.aborted) {
      for (const id of priority) queued.priority.add(id)
      return waitForPass(queued, signal)
    }
    if (running === null && options?.force !== true && this.#now() < host.retryAt) return Promise.resolve(false)
    return waitForPass(this.#schedule(host, priority), signal)
  }

  #schedule(host: HostState, priority: Set<string>): SyncPass {
    const id = host.spec.id
    const controller = new AbortController()
    const signal = AbortSignal.any([host.signal, controller.signal])
    const immediate = host.running === null
    const priorStatus = host.status
    if (immediate) {
      host.status = 'syncing'
      this.#setProgress(host, 'connecting')
    }
    const previous = this.#pending.get(id) ?? Promise.resolve(false)
    const result = previous.then(async () => {
      if (host.queued === pass) host.queued = null
      host.running = pass
      await host.loaded
      if (signal.aborted) {
        if (immediate) {
          host.status = priorStatus
          this.#setProgress(host)
        }
        return false
      }
      return this.#sync(host, priority, signal, immediate ? priorStatus : host.status)
    }).catch(() => false).then((completed) => {
      host.running = null
      if (this.#pending.get(id) === result) this.#pending.delete(id)
      for (const finish of pass.waiters) finish(completed)
      return completed
    })
    const pass: SyncPass = { controller, priority, result, unbounded: false, waiters: new Set() }
    if (immediate) host.running = pass
    else host.queued = pass
    this.#pending.set(id, result)
    return pass
  }

  async syncAll(options?: SyncOptions): Promise<void> {
    const ids = [...this.#hosts.keys()].values()
    const worker = async () => {
      for (const id of ids) {
        if (options?.signal?.aborted) return
        await this.syncHost(id, options)
      }
    }
    await Promise.all([worker(), worker()])
  }

  ensureSessionSynced(hostId: string, nativeSessionId: string, signal?: AbortSignal): Promise<boolean> {
    return this.syncHost(hostId, { force: true, prioritySessionIds: [nativeSessionId], ...(signal === undefined ? {} : { signal }) })
  }

  prioritizeSession(hostId: string, nativeSessionId: string): Promise<boolean> {
    const host = this.#hosts.get(hostId)
    if (host === undefined || host.signal.aborted) return Promise.resolve(false)
    host.urgent.add(nativeSessionId)
    const promise = new Promise<boolean>((resolve) => {
      const waiters = host.urgentWaiters.get(nativeSessionId) ?? new Set()
      waiters.add(resolve)
      host.urgentWaiters.set(nativeSessionId, waiters)
    })
    if (host.running === null) void this.syncHost(hostId, { force: true, prioritySessionIds: [nativeSessionId] })
    else host.running.unbounded = true
    return promise
  }

  downloadProgress(hostId: string, nativeSessionId: string): { syncedBytes: number; totalBytes: number } | undefined {
    const active = this.#hosts.get(hostId)?.activeDownload
    if (active === undefined || !active.ids.has(nativeSessionId)) return undefined
    return { syncedBytes: active.syncedBytes, totalBytes: active.totalBytes }
  }

  #resolveUrgent(host: HostState, ids: Iterable<string>, ok: boolean): void {
    for (const id of ids) {
      host.urgent.delete(id)
      const waiters = host.urgentWaiters.get(id)
      if (waiters === undefined) continue
      host.urgentWaiters.delete(id)
      for (const finish of waiters) finish(ok)
    }
  }

  #failAllUrgent(host: HostState): void {
    this.#resolveUrgent(host, [...host.urgentWaiters.keys(), ...host.urgent], false)
  }

  touch(hostId: string, relPath: string): void {
    const host = this.#hosts.get(hostId)
    if (host === undefined) return
    const at = this.#now()
    void host.loaded.then(() => {
      if (Object.hasOwn(host.manifest.files, relPath)) {
        const file = host.manifest.files[relPath]
        file.lastAccessedAt = Math.max(at, file.lastAccessedAt)
      }
    })
  }

  async dispose(): Promise<void> {
    this.#lifetime.abort()
    for (const host of this.#hosts.values()) this.#failAllUrgent(host)
    await Promise.all([...this.#pending.values(), ...[...this.#hosts.values()].map(host => host.loaded)])
    this.#hosts.clear()
  }

  #setProgress(host: HostState, phase?: RemoteSyncPhase, syncedFiles?: number, totalFiles?: number): void {
    host.phase = phase
    host.syncedFiles = syncedFiles
    host.totalFiles = totalFiles
  }

  async #sync(host: HostState, priority: ReadonlySet<string>, signal: AbortSignal, previous: HostState['status']): Promise<boolean> {
    host.status = 'syncing'
    this.#setProgress(host, 'connecting')
    const progress: SyncProgress = { touched: new Set(), changed: false, dirty: false }
    let completed = false
    try {
      const transport = this.#transportFactory(host.spec)
      try {
        const info = await transport.probe(signal)
        signal.throwIfAborted()
        if (info === null) throw new Error('Remote mirror host is offline')
        const hostname = stringOf(info.hostname)
        if (hostname !== undefined && host.spec.label === redactRemoteEndpoint(host.spec.endpoint) && host.roots.label !== hostname) {
          host.roots.label = hostname
          this.#notify(host.spec.id, this.#onProgress)
        }
        await this.#transfer(host, transport, priority, progress, signal)
      } finally {
        await transport.dispose?.()
      }
      const lastSyncAt = this.#now()
      await this.#save(host, signal, lastSyncAt)
      host.manifest.lastSyncAt = lastSyncAt
      host.status = 'ready'
      this.#setProgress(host)
      host.retryAt = 0
      host.backoff = 0
      completed = true
      return true
    } catch {
      if (!host.signal.aborted) await this.#checkpoint(host, progress, host.signal).catch(() => null)
      this.#setProgress(host)
      if (signal.aborted) host.status = previous
      else {
        host.status = 'offline'
        host.backoff = host.backoff === 0 ? MIN_BACKOFF_MS : Math.min(MAX_BACKOFF_MS, host.backoff * 2)
        host.retryAt = this.#now() + host.backoff
      }
      return false
    } finally {
      const queued = host.queued !== null && !host.queued.controller.signal.aborted ? host.queued : null
      if (!host.signal.aborted && host.urgent.size > 0 && (completed || queued !== null)) {
        const next = queued ?? this.#schedule(host, new Set(host.urgent))
        next.unbounded = true
      } else {
        this.#failAllUrgent(host)
      }
      if (progress.changed && !host.signal.aborted) this.#notify(host.spec.id, this.#onChange)
    }
  }

  #notify(hostId: string, callback: MirrorOptions['onChange']): void {
    if (this.#lifetime.signal.aborted) return
    try {
      callback?.(hostId)
    } catch {
      return
    }
  }

  async #drainUrgent(
    host: HostState,
    transport: RemoteTransport,
    progress: SyncProgress,
    signal: AbortSignal,
    cache: { entries?: readonly RemoteFileEntry[] },
  ): Promise<void> {
    while (host.urgent.size > 0) {
      const ids = new Set(host.urgent)
      host.urgent.clear()
      const entries = cache.entries ??= await listFiles(transport, signal, TRANSCRIPT_PREFIXES)
      const selected = new Map<string, RemoteFileEntry>()
      for (const entry of entries) {
        const path = entry.relPath
        if (path.endsWith('/transcript_full.jsonl')) continue
        if ((path.startsWith('claude/') || path.startsWith('antigravity/')) && matchesTranscript(path, ids)) {
          selected.set(path, entry)
        }
      }
      if (entries.some(entry => entry.relPath.startsWith('codex/'))) {
        for (const entry of await listFiles(transport, signal, CODEX_PREFIXES, ids)) {
          if (entry.relPath.startsWith('codex/')) selected.set(entry.relPath, entry)
        }
      }
      const list = [...selected.values()].sort((a, b) => b.mtimeMs - a.mtimeMs)
      let synced = 0
      try {
        for (const entry of list) {
          this.#setProgress(host, 'transcripts', synced, list.length)
          host.activeDownload = { ids, syncedBytes: 0, totalBytes: entry.size }
          await this.#syncFile(host, transport, entry, progress, signal, (syncedBytes, totalBytes) => {
            host.activeDownload = { ids, syncedBytes, totalBytes }
          })
          synced++
          this.#setProgress(host, 'transcripts', synced, list.length)
        }
      } finally {
        delete host.activeDownload
      }
      await this.#checkpoint(host, progress, signal)
      if (progress.changed) this.#notify(host.spec.id, this.#onChange)
      this.#resolveUrgent(host, ids, true)
    }
  }

  async #transfer(
    host: HostState, transport: RemoteTransport, priority: ReadonlySet<string>, progress: SyncProgress, signal: AbortSignal,
  ): Promise<void> {
    if (!(await this.#hostDirectory(host, true))) throw new Error('Unsafe remote mirror directory')
    const cache: { entries?: readonly RemoteFileEntry[] } = {}
    await this.#drainUrgent(host, transport, progress, signal, cache)
    this.#setProgress(host, 'listing')
    const paseoEntries = (await listFiles(transport, signal, PASEO_PREFIXES))
      .filter(entry => entry.relPath.startsWith('paseo/'))
      .sort((a, b) => Number(b.relPath.startsWith('paseo/projects/')) - Number(a.relPath.startsWith('paseo/projects/'))
        || b.mtimeMs - a.mtimeMs)
    this.#setProgress(host, 'metadata', 0, paseoEntries.length)
    await this.#syncMetadata(host, transport, paseoEntries, progress, signal, cache)
    await this.#checkpoint(host, progress, signal)
    if (progress.changed) this.#notify(host.spec.id, this.#onProgress)
    if (!(await this.#hostDirectory(host, false))) throw new Error('Unsafe remote mirror directory')
    this.#setProgress(host, 'listing')
    const transcriptEntries = cache.entries ?? await listFiles(transport, signal, TRANSCRIPT_PREFIXES)
    const transcripts = await selectTranscripts(host, transport, transcriptEntries, priority, signal, this.#catalogEdges)
    this.#setProgress(host, 'transcripts', 0, transcripts.length)
    let lastProgress = -Infinity
    let syncedTranscripts = 0
    for (const entry of transcripts) {
      await this.#drainUrgent(host, transport, progress, signal, cache)
      const updated = await this.#syncFile(host, transport, entry, progress, signal)
      syncedTranscripts++
      this.#setProgress(host, 'transcripts', syncedTranscripts, transcripts.length)
      if (updated) {
        const now = this.#now()
        if (now - lastProgress >= PROGRESS_INTERVAL_MS) {
          lastProgress = now
          await this.#checkpoint(host, progress, signal)
          this.#notify(host.spec.id, this.#onProgress)
        }
      }
    }
    await this.#drainUrgent(host, transport, progress, signal, cache)
    await this.#evict(host, progress, signal)
  }

  async #syncMetadata(
    host: HostState,
    transport: RemoteTransport,
    entries: readonly RemoteFileEntry[],
    progress: SyncProgress,
    signal: AbortSignal,
    cache: { entries?: readonly RemoteFileEntry[] },
  ): Promise<void> {
    const pending: RemoteFileEntry[] = []
    let completed = 0
    for (const entry of entries) {
      const previous = Object.hasOwn(host.manifest.files, entry.relPath) ? host.manifest.files[entry.relPath] : null
      const path = await this.#filePath(host, entry.relPath, false)
      const info = typeof path === 'string' ? await statIfPresent(path) : null
      if (previous !== null && previous.ino === entry.ino && previous.absPath === entry.absPath
        && info !== null && info.isFile() && info.nlink === 1 && info.size === previous.syncedBytes
        && previous.syncedBytes === entry.size && previous.size === entry.size && previous.mtimeMs === entry.mtimeMs) {
        completed++
      } else {
        pending.push(entry)
      }
    }
    this.#setProgress(host, 'metadata', completed, entries.length)
    const fallback: RemoteFileEntry[] = []
    if (transport.readBatch !== undefined) {
      const small = pending.filter(entry => entry.size <= 16_384)
      for (const entry of pending) {
        if (entry.size > 16_384) fallback.push(entry)
      }
      const byPath = new Map(small.map(entry => [entry.relPath, entry]))
      let cursor = 0
      while (cursor < small.length) {
        signal.throwIfAborted()
        const slice = small.slice(cursor, cursor + 64)
        const batch = await transport.readBatch(slice, signal)
        if (batch === null || batch.length === 0) {
          for (let index = cursor; index < small.length; index++) fallback.push(small[index])
          break
        }
        const received = new Set<string>()
        for (const item of batch) {
          const entry = byPath.get(item.relPath)
          if (entry === undefined) continue
          const target = await this.#writableFile(host, entry.relPath)
          if (target === null) continue
          await writeAtomically(target.path, signal, async (file) => { await file.writeFile(item.data) })
          host.manifest.files[entry.relPath] = {
            relPath: entry.relPath,
            absPath: entry.absPath,
            ino: entry.ino,
            mtimeMs: entry.mtimeMs,
            size: item.size,
            syncedBytes: item.size,
            lastAccessedAt: this.#now(),
          }
          received.add(entry.relPath)
          progress.changed = progress.dirty = true
        }
        let lastIdx = -1
        for (let index = 0; index < slice.length; index++) {
          if (received.has(slice[index].relPath)) lastIdx = index
        }
        if (lastIdx < 0) {
          for (let index = cursor; index < small.length; index++) fallback.push(small[index])
          break
        }
        for (let index = 0; index <= lastIdx; index++) {
          if (!received.has(slice[index].relPath)) fallback.push(slice[index])
        }
        cursor += lastIdx + 1
        completed += received.size
        this.#setProgress(host, 'metadata', completed, entries.length)
        await this.#checkpoint(host, progress, signal)
        this.#notify(host.spec.id, this.#onProgress)
        await this.#drainUrgent(host, transport, progress, signal, cache)
      }
    } else {
      for (const entry of pending) fallback.push(entry)
    }
    let lastProgress = -Infinity
    for (const entry of fallback) {
      await this.#drainUrgent(host, transport, progress, signal, cache)
      const updated = await this.#syncFile(host, transport, entry, progress, signal)
      completed++
      this.#setProgress(host, 'metadata', completed, entries.length)
      if (updated) {
        const now = this.#now()
        if (now - lastProgress >= PROGRESS_INTERVAL_MS) {
          lastProgress = now
          await this.#checkpoint(host, progress, signal)
          this.#notify(host.spec.id, this.#onProgress)
        }
      }
    }
  }

  async #hostDirectory(host: HostState, create: boolean): Promise<boolean | null> {
    const base = await directory(this.#base, create)
    return base === true ? directory(host.roots.root, create) : base
  }

  async #filePath(host: HostState, relPath: string, create: boolean): Promise<string | false | null> {
    const path = resolve(host.roots.root, relPath)
    if (!path.startsWith(host.roots.root + sep) || !isAllowedRemoteRelPath(relPath)) return false
    const root = await this.#hostDirectory(host, create)
    if (root !== true) return root
    let parent = host.roots.root
    for (const part of relPath.split('/').slice(0, -1)) {
      parent = join(parent, part)
      const info = await directory(parent, create)
      if (info !== true) return info
    }
    return path
  }

  async #writableFile(host: HostState, relPath: string): Promise<{ path: string; size?: number } | null> {
    const path = await this.#filePath(host, relPath, true)
    if (typeof path !== 'string') return null
    const info = await statIfPresent(path)
    if (info !== null && (!info.isFile() || info.nlink !== 1)) return null
    return { path, ...(info === null ? {} : { size: info.size }) }
  }

  async #syncFile(
    host: HostState,
    transport: RemoteTransport,
    entry: RemoteFileEntry,
    progress: SyncProgress,
    signal: AbortSignal,
    onChunk?: (syncedBytes: number, totalBytes: number) => void,
  ): Promise<boolean> {
    signal.throwIfAborted()
    const { relPath, size, ino, mtimeMs, absPath } = entry
    const target = await this.#writableFile(host, relPath)
    if (target === null) return false
    const transcript = !relPath.startsWith('paseo/')
    if (transcript) progress.touched.add(relPath)
    const previous = Object.hasOwn(host.manifest.files, relPath) ? host.manifest.files[relPath] : null
    const localSize = target.size
    let offset = 0
    if (previous !== null && previous.ino === ino && previous.absPath === absPath && localSize === previous.syncedBytes) {
      if (previous.syncedBytes === size && previous.size === size && previous.mtimeMs === mtimeMs) return false
      if (transcript && size > previous.syncedBytes) offset = previous.syncedBytes
    }
    let syncedBytes = size
    await writeAtomically(target.path, signal, async (file) => {
      syncedBytes = await download(file, transport, entry, offset, this.#chunkBytes, signal, onChunk)
    }, offset > 0)
    host.manifest.files[relPath] = { relPath, absPath, ino, mtimeMs, size: syncedBytes, syncedBytes, lastAccessedAt: this.#now() }
    progress.changed = progress.dirty = true
    return true
  }

  async #checkpoint(host: HostState, progress: SyncProgress, signal: AbortSignal): Promise<void> {
    if (!progress.dirty) return
    await this.#save(host, signal)
    progress.dirty = false
  }

  async #save(host: HostState, signal: AbortSignal, lastSyncAt = host.manifest.lastSyncAt): Promise<void> {
    if (!(await this.#hostDirectory(host, true))) throw new Error('Unsafe remote mirror directory')
    const path = join(host.roots.root, 'manifest.json')
    const info = await statIfPresent(path)
    if (info !== null && (!info.isFile() || info.nlink !== 1)) throw new Error('Unsafe remote mirror manifest')
    const manifest = { ...host.manifest, label: host.roots.label, ...(lastSyncAt === undefined ? {} : { lastSyncAt }) }
    await writeAtomically(path, signal, file => file.writeFile(JSON.stringify(manifest)))
  }

  async #evict(host: HostState, progress: SyncProgress, signal: AbortSignal): Promise<void> {
    const files = Object.values(host.manifest.files)
    let size = files.reduce((total, file) => total + file.size, 0)
    if (size <= this.#maxBytes) return
    const candidates = files.filter(({ relPath }) => !relPath.startsWith('paseo/') && !progress.touched.has(relPath))
      .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt)
    for (const file of candidates) {
      signal.throwIfAborted()
      const path = await this.#filePath(host, file.relPath, false)
      if (path === false) continue
      if (path !== null) {
        const info = await statIfPresent(path)
        if (info !== null) {
          if (!info.isFile() || info.nlink !== 1) continue
          await unlink(path)
        }
      }
      Reflect.deleteProperty(host.manifest.files, file.relPath)
      progress.changed = progress.dirty = true
      size -= file.size
      if (size <= this.#maxBytes) break
    }
  }
}

export function createRemoteMirrorManager(options?: MirrorOptions): RemoteMirrorManager {
  return new RemoteMirrorManager(options)
}
