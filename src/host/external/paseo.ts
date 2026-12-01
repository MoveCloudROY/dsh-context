import { constants } from 'node:fs'
import { lstat, open, opendir, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { stringOf } from '../../shared/decode'
import { isExternalSessionId, parseExternalSessionId, type ExternalSessionId } from '../../shared/external'
import { asRecord } from '../record'
import type {
  OrchestratorAdapter,
  OrchestratorEdge,
  OrchestratorNode,
  OrchestratorProject,
  OrchestratorTargetRef,
  OrchestratorWorkspace,
} from './types'

const JSON_SUFFIX = '.json'
const JSON_SPACE = /^[ \t\r\n]*$/u
const EXCLUDED_FILES = new Set(['config.json', 'daemon-keypair.json', 'push-tokens.json', 'local-credential.json'])
const MAX_AGENT_BYTES = 1024 * 1024
const MAX_INDEX_BYTES = 16 * 1024 * 1024
const MAX_INDEX_ELEMENT_BYTES = 1024 * 1024
const optionalFlags: Partial<Pick<typeof constants, 'O_NOFOLLOW' | 'O_NONBLOCK'>> = constants
const OPEN_FLAGS = constants.O_RDONLY | (optionalFlags.O_NOFOLLOW ?? 0) | (optionalFlags.O_NONBLOCK ?? 0)

async function isDirectory(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => null))?.isDirectory() === true
}

async function* directoryEntries(path: string) {
  try {
    if (await isDirectory(path)) yield* await opendir(path)
  } catch {
    return
  }
}

async function* metadataChunks(file: FileHandle, maxBytes: number): AsyncGenerator<string> {
  const stream = file.createReadStream({ autoClose: false, end: maxBytes })
  const decoder = new StringDecoder('utf8')
  let size = 0
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      size += chunk.length
      if (size > maxBytes) throw new RangeError('Paseo metadata exceeds the size limit')
      yield decoder.write(chunk)
    }
    yield decoder.end()
  } finally {
    stream.destroy()
  }
}

async function readMetadata<T>(
  path: string,
  maxBytes: number,
  read: (chunks: AsyncIterable<string>) => Promise<T>,
): Promise<T | undefined> {
  try {
    const before = await lstat(path)
    if (!before.isFile() || before.nlink !== 1 || before.size > maxBytes) return
    const file = await open(path, OPEN_FLAGS)
    try {
      const opened = await file.stat()
      if (opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1 || opened.size > maxBytes) return
      return await read(metadataChunks(file, maxBytes))
    } finally {
      await file.close()
    }
  } catch {
    return
  }
}

function parseJson(text: string): unknown {
  return JSON.parse(text)
}

async function readIndex<T>(chunks: AsyncIterable<string>, decode: (value: unknown) => T | undefined): Promise<T[]> {
  const rows: T[] = []
  let opened = false
  let closed = false
  let first = true
  let depth = 0
  let quoted = false
  let escaped = false
  let parts: string[] = []
  let elementBytes = 0

  for await (const chunk of chunks) {
    let start = 0
    for (let index = 0; index < chunk.length; index++) {
      const char = chunk[index]
      if (!opened || closed) {
        if (JSON_SPACE.test(char)) continue
        if (closed || char !== '[') return []
        opened = true
        start = index + 1
      } else if (quoted) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') quoted = false
      } else if (depth === 0 && (char === ',' || char === ']')) {
        const tail = chunk.slice(start, index)
        if (elementBytes + Buffer.byteLength(tail) > MAX_INDEX_ELEMENT_BYTES) return []
        const text = parts.join('') + tail
        if (!first || char !== ']' || !JSON_SPACE.test(text)) {
          const row = decode(parseJson(text))
          if (row !== undefined) rows.push(row)
        }
        parts = []
        elementBytes = 0
        start = index + 1
        first = false
        closed = char === ']'
      } else if (char === '"') quoted = true
      else if (char === '{' || char === '[') depth++
      else if (char === '}' || char === ']') {
        if (depth === 0) return []
        depth--
      }
    }
    if (opened && !closed) {
      const part = chunk.slice(start)
      elementBytes += Buffer.byteLength(part)
      if (elementBytes > MAX_INDEX_ELEMENT_BYTES) return []
      parts.push(part)
    }
  }

  return closed ? rows : []
}

function timestampOf(value: unknown): number | undefined {
  const time = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/u.test(value) ? Date.parse(value) : value
  return typeof time === 'number' && Number.isSafeInteger(time) && time >= 0 ? time : undefined
}

function nativeIdOf(value: unknown): string | undefined {
  return typeof value === 'string' ? parseExternalSessionId(`ext:paseo:${value}`)?.nativeId : undefined
}

function pluginConversationId(value: unknown): string | undefined {
  const persisted = asRecord(value)
  return nativeIdOf(asRecord(persisted?.data)?.conversationId ?? persisted?.conversationId)
}

function pluginSessionId(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.startsWith('plugin:')) return
  try {
    return pluginConversationId(parseJson(value.slice('plugin:'.length)))
  } catch {
    return
  }
}

function targetRefOf(provider: string | undefined, persistence: Record<string, unknown> | null): OrchestratorTargetRef | undefined {
  if (persistence === null) return
  const persistedProvider = stringOf(persistence.provider)
  if (persistedProvider !== undefined && persistedProvider !== provider) return
  const metadata = asRecord(persistence.metadata)
  let nativeSessionId: string | undefined
  switch (provider) {
    case 'codex':
      nativeSessionId = nativeIdOf(persistence.sessionId) ?? nativeIdOf(metadata?.threadId)
      break
    case 'claude':
      nativeSessionId = nativeIdOf(persistence.sessionId) ?? nativeIdOf(persistence.nativeHandle)
      break
    case 'antigravity':
      nativeSessionId = pluginConversationId(metadata?.pluginProviderPersistence) ?? pluginSessionId(persistence.sessionId)
      break
    default:
      return
  }
  if (nativeSessionId !== undefined) return { harness: provider, nativeSessionId }
}

interface AgentMetadata {
  node: OrchestratorNode
  edge: OrchestratorEdge | undefined
}

function agentOf(value: unknown, id: string, sessionId: ExternalSessionId): AgentMetadata | undefined {
  const row = asRecord(value)
  if (row?.id !== id) return
  const createdAt = timestampOf(row.createdAt)
  if (createdAt === undefined) return
  const updatedAt = Math.max(createdAt, timestampOf(row.updatedAt) ?? createdAt)
  const persistence = asRecord(row.persistence)
  const provider = stringOf(row.provider) ?? stringOf(persistence?.provider)
  const targetRef = targetRefOf(provider, persistence)
  const config = asRecord(row.config)
  const runtime = asRecord(row.runtimeInfo)
  const cwd = stringOf(row.cwd)
  const title = stringOf(row.title)
  const workspaceId = stringOf(row.workspaceId)
  const model = stringOf(config?.model) ?? stringOf(runtime?.model)
  const thinking = stringOf(config?.thinkingOptionId) ?? stringOf(runtime?.thinkingOptionId)
  const mode = stringOf(row.lastModeId) ?? stringOf(config?.modeId)
  const status = stringOf(row.lastStatus)
  const parentId = nativeIdOf(asRecord(row.labels)?.['paseo.parent-agent-id'])
  return {
    node: {
      id,
      session: {
        id: sessionId,
        createdAt,
        updatedAt,
        fidelity: targetRef === undefined ? 'metadata-only' : 'full',
        cotFidelity: targetRef === undefined ? 'none' : targetRef.harness === 'codex' ? 'summary' : 'plaintext',
        ...(cwd === undefined ? {} : { cwd }),
        ...(title === undefined ? {} : { title }),
      },
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(provider === undefined ? {} : { provider }),
      ...(targetRef === undefined ? {} : { targetRef }),
      ...(model === undefined ? {} : { model }),
      ...(thinking === undefined ? {} : { thinking }),
      ...(mode === undefined ? {} : { mode }),
      ...(status === undefined ? {} : { status }),
    },
    edge: parentId === undefined || parentId === id ? undefined : { parentId, childId: id, kind: 'spawn', dispatchedAt: createdAt },
  }
}

function projectOf(value: unknown): OrchestratorProject | undefined {
  const row = asRecord(value)
  const id = stringOf(row?.projectId)
  const root = stringOf(row?.rootPath)
  if (id === undefined || root === undefined) return
  const displayName = stringOf(row?.displayName)
  return { id, root, ...(displayName === undefined ? {} : { displayName }) }
}

function workspaceOf(value: unknown): OrchestratorWorkspace | undefined {
  const row = asRecord(value)
  const id = stringOf(row?.workspaceId)
  const projectId = stringOf(row?.projectId)
  const cwd = stringOf(row?.cwd)
  if (id === undefined || projectId === undefined || cwd === undefined) return
  const mainRepoRoot = stringOf(row?.mainRepoRoot)
  const worktreeRoot = stringOf(row?.worktreeRoot)
  const branch = stringOf(row?.branch)
  const baseBranch = stringOf(row?.baseBranch)
  const displayName = stringOf(row?.displayName)
  return {
    id,
    projectId,
    cwd,
    ...(mainRepoRoot === undefined ? {} : { mainRepoRoot }),
    ...(worktreeRoot === undefined ? {} : { worktreeRoot }),
    ...(branch === undefined ? {} : { branch }),
    ...(baseBranch === undefined ? {} : { baseBranch }),
    ...(displayName === undefined ? {} : { displayName }),
  }
}

async function readAgents(agentsDir: string) {
  const agents = new Map<string, AgentMetadata>()
  for await (const group of directoryEntries(agentsDir)) {
    if (!group.isDirectory() || group.name.endsWith('.tmp')) continue
    const folder = join(agentsDir, group.name)
    for await (const entry of directoryEntries(folder)) {
      const name = entry.name
      if (!entry.isFile() || !name.endsWith(JSON_SUFFIX) || name.endsWith('.tmp.json') || EXCLUDED_FILES.has(name.toLowerCase())) continue
      const id = name.slice(0, -JSON_SUFFIX.length)
      const sessionId = `ext:paseo:${id}`
      if (!isExternalSessionId(sessionId)) continue
      const agent = await readMetadata(join(folder, name), MAX_AGENT_BYTES, async (chunks) => {
        let text = ''
        for await (const chunk of chunks) text += chunk
        return agentOf(parseJson(text), id, sessionId)
      })
      if (agent === undefined) continue
      const previous = agents.get(id)
      if (previous === undefined || previous.node.session.updatedAt < agent.node.session.updatedAt) agents.set(id, agent)
    }
  }
  const nodes: OrchestratorNode[] = []
  const edges: OrchestratorEdge[] = []
  for (const { node, edge } of agents.values()) {
    nodes.push(node)
    if (edge !== undefined) edges.push(edge)
  }
  return { nodes, edges }
}

async function readProjects(folder: string) {
  if (!(await isDirectory(folder))) return { projects: [], workspaces: [] }
  const [projects, workspaces] = await Promise.all([
    readMetadata(join(folder, 'projects.json'), MAX_INDEX_BYTES, chunks => readIndex(chunks, projectOf)),
    readMetadata(join(folder, 'workspaces.json'), MAX_INDEX_BYTES, chunks => readIndex(chunks, workspaceOf)),
  ])
  return { projects: projects ?? [], workspaces: workspaces ?? [] }
}

export function createPaseoAdapter(): OrchestratorAdapter {
  return {
    orchestrator: 'paseo',
    version: 1,
    async discoverTopology({ root }) {
      const folder = resolve(root || join(homedir(), '.paseo'))
      if (!(await isDirectory(folder))) return { nodes: [], edges: [], projects: [], workspaces: [] }
      const [agents, projects] = await Promise.all([
        readAgents(join(folder, 'agents')),
        readProjects(join(folder, 'projects')),
      ])
      return { ...agents, ...projects }
    },
  }
}
