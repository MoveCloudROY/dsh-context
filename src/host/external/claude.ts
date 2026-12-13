import { constants, type Stats } from 'node:fs'
import { lstat, open, readdir, realpath, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { asPlainObject, stringOf } from '../../shared/decode'
import type { ExternalContentBlock, ExternalContentResponse, ExternalSessionId } from '../../shared/external'
import { cliSubagentCatalogsOf, cliSubagentTasksOf, type PendingCliSubagent } from '../cliSubagents'
import type { CanonicalEvent, DiscoveredExternalSession, ExternalContentQuery, HarnessAdapter } from './types'

const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/iu
const AGENT = /^agent-[a-z\d][a-z\d_-]{0,127}$/iu
const CHUNK_BYTES = 64 * 1024
const DISCOVERY_PREFIX_BYTES = 256 * 1024
const DISCOVERY_TAIL_BYTES = 64 * 1024
const MAX_LINE_BYTES = 16 * 1024 * 1024
const optionalOpenFlags: { O_NOFOLLOW?: number; O_NONBLOCK?: number } = constants
const TOOL_NAMES = new Map([
  ['Bash', 'bash'], ['Read', 'read'], ['Write', 'write'], ['Edit', 'edit'],
  ['Glob', 'glob'], ['Grep', 'grep'], ['Skill', 'skill'], ['AskUserQuestion', 'ask_user_question'],
])
const USAGE_KEYS = [
  ['input_tokens', 'inputTokens'],
  ['cache_creation_input_tokens', 'cacheWriteTokens'],
  ['cache_read_input_tokens', 'cacheReadTokens'],
  ['output_tokens', 'outputTokens'],
] as const

type Row = Record<string, unknown>
type TextBlock = { type: 'text' | 'reasoning'; text: string }
type ToolBlock = { type: 'tool-call'; id: string; name: string; arguments: string }
type Block = TextBlock | ToolBlock
type Usage = Partial<Record<(typeof USAGE_KEYS)[number][1], number>>
type AssistantData = {
  turn: number
  step: number
  message: { id: string; role: 'assistant'; source: { kind: 'model'; model: string; provider: string }; content: Block[] }
  stream: []
  usage?: Usage
}
type Assistant = { seq: number; turn: number; step: number; data?: AssistantData; indices: Set<number>; calls: Set<string> }
type CompactionData = {
  compactionId: string
  preTokens?: number
  summary?: TextBlock[]
  shadowedSeqs?: number[]
  shadowedRange?: { start: number; end: number }
}

function idOf(nativeId: string): ExternalSessionId {
  return `ext:claude:${nativeId}`
}

function transcriptOf(path: string): { id: ExternalSessionId; parentSession?: ExternalSessionId } | null {
  const file = basename(path)
  if (!file.endsWith('.jsonl')) return null
  const nativeId = file.slice(0, -6)
  const dir = dirname(path)
  if (basename(dir) !== 'subagents') return UUID.test(nativeId) ? { id: idOf(nativeId) } : null
  const parent = basename(dirname(dir))
  return UUID.test(parent) && AGENT.test(nativeId)
    ? { id: idOf(nativeId), parentSession: idOf(parent) }
    : null
}

function pathOf({ ref, meta }: DiscoveredExternalSession): string | null {
  return transcriptOf(ref)?.id === meta.id ? ref : null
}

async function fileStat(path: string): Promise<Stats | null> {
  try {
    if (await realpath(path) !== path) return null
    const stat = await lstat(path)
    return stat.isFile() && stat.nlink === 1 ? stat : null
  } catch {
    return null
  }
}

function revisionOf(stat: Stats): string {
  return `${stat.size}:${stat.mtimeMs}:${stat.ino}`
}

function rowOf(line: string): Row | null {
  try {
    return asPlainObject(JSON.parse(line))
  } catch {
    return null
  }
}

async function* rowsOf(
  file: FileHandle, from: number, to: number, atEof: boolean, signal?: AbortSignal,
): AsyncGenerator<Row> {
  const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, to - from))
  const decoder = new StringDecoder('utf8')
  const pieces: string[] = []
  let lineBytes = from === 0 ? 0 : Infinity
  let offset = from

  function finish(tail?: Buffer) {
    const end = decoder.end(tail)
    const row = lineBytes <= MAX_LINE_BYTES ? rowOf(pieces.join('') + end) : null
    pieces.length = 0
    lineBytes = 0
    return row
  }

  while (offset < to) {
    signal?.throwIfAborted()
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, to - offset), offset)
    if (bytesRead === 0) throw new Error('Claude transcript shortened during read')
    offset += bytesRead
    const bytes = buffer.subarray(0, bytesRead)
    let start = 0
    for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
      lineBytes += end - start
      const row = finish(bytes.subarray(start, end))
      if (row !== null) yield row
      start = end + 1
    }
    if (start < bytes.length) {
      lineBytes += bytes.length - start
      if (lineBytes <= MAX_LINE_BYTES) pieces.push(decoder.write(bytes.subarray(start)))
      else pieces.length = 0
    }
  }
  if (atEof && pieces.length > 0) {
    const row = finish()
    if (row !== null) yield row
  }
}

async function withTranscript<T>(
  path: string,
  read: (file: FileHandle, stat: Stats) => Promise<T>,
  signal?: AbortSignal,
): Promise<T | null> {
  try {
    signal?.throwIfAborted()
    const entry = await fileStat(path)
    if (entry === null) return null
    const file = await open(path, constants.O_RDONLY | (optionalOpenFlags.O_NOFOLLOW ?? 0) | (optionalOpenFlags.O_NONBLOCK ?? 0))
    try {
      const stat = await file.stat()
      if (entry.dev !== stat.dev || entry.ino !== stat.ino || stat.nlink !== 1) return null
      const value = await read(file, stat)
      signal?.throwIfAborted()
      const latest = await file.stat()
      return stat.ctimeMs === latest.ctimeMs && revisionOf(stat) === revisionOf(latest) ? value : null
    } finally {
      await file.close()
    }
  } catch {
    return null
  }
}

function timestampOf(value: unknown): number | undefined {
  const time = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(time) && time >= 0 ? time : undefined
}

function titleOf(row: Row): string | undefined {
  if (row.type === 'custom-title') return stringOf(row.customTitle)
  if (row.type === 'summary') return stringOf(row.summary)
  return undefined
}

async function metadataOf(file: FileHandle, stat: Stats) {
  let createdAt: number | undefined
  let cwd: string | undefined
  let title: string | undefined
  let summary: string | undefined
  const mtime = Math.trunc(stat.mtimeMs)
  const birthtime = stat.birthtimeMs > 0 ? Math.trunc(stat.birthtimeMs) : mtime

  async function collect(from: number, to: number) {
    let latest: number | undefined
    for await (const row of rowsOf(file, from, to, to === stat.size)) {
      const timestamp = timestampOf(row.timestamp)
      if (timestamp !== undefined) {
        createdAt = Math.min(createdAt ?? timestamp, timestamp)
        latest = Math.max(latest ?? timestamp, timestamp)
      }
      cwd = stringOf(row.cwd) ?? cwd
      const name = titleOf(row)
      if (name !== undefined) {
        if (row.type === 'custom-title') title = name
        else summary = name
      }
    }
    return latest
  }

  const end = Math.min(stat.size, DISCOVERY_PREFIX_BYTES)
  let updatedAt = await collect(0, end)
  if (end < stat.size) {
    const tailUpdatedAt = await collect(stat.size - DISCOVERY_TAIL_BYTES - 1, stat.size)
    updatedAt = Math.max(updatedAt ?? 0, tailUpdatedAt ?? mtime)
  }
  const name = title ?? summary
  return {
    createdAt: createdAt ?? birthtime,
    updatedAt: updatedAt ?? mtime,
    ...(cwd === undefined ? {} : { cwd }),
    ...(name === undefined ? {} : { title: name }),
  }
}

function entriesOf(path: string) {
  return readdir(path, { withFileTypes: true }).catch(() => [])
}

async function discover(root: string): Promise<DiscoveredExternalSession[]> {
  const path = await realpath(resolve(root || join(homedir(), '.claude', 'projects'))).catch(() => null)
  if (path === null) return []
  const sessions = new Map<ExternalSessionId, DiscoveredExternalSession>()
  async function add(ref: string) {
    const transcript = transcriptOf(ref)
    if (transcript === null) return
    const details = await withTranscript(ref, metadataOf)
    if (details === null) return
    const { id, parentSession } = transcript
    const previous = sessions.get(id)
    if (previous !== undefined
      && (previous.meta.updatedAt > details.updatedAt || (previous.meta.updatedAt === details.updatedAt && previous.ref < ref))) return
    sessions.set(id, {
      ref,
      meta: {
        id,
        ...details,
        fidelity: 'full',
        cotFidelity: 'plaintext',
        ...(parentSession === undefined ? {} : { parentSession, origin: 'subagent' }),
      },
    })
  }
  for (const project of await entriesOf(path)) {
    if (!project.isDirectory()) continue
    const dir = join(path, project.name)
    for (const entry of await entriesOf(dir)) {
      const file = join(dir, entry.name)
      if (entry.isFile() && UUID.test(basename(entry.name, '.jsonl'))) await add(file)
      if (!entry.isDirectory() || !UUID.test(entry.name)) continue
      const children = join(file, 'subagents')
      if (await realpath(children).catch(() => null) !== children) continue
      for (const child of await entriesOf(children)) {
        if (child.isFile()) await add(join(children, child.name))
      }
    }
  }
  return [...sessions.values()]
}

function blocksOf(value: unknown): unknown[] {
  if (typeof value === 'string') return [{ type: 'text', text: value }]
  return Array.isArray(value) ? value : []
}

function textOf(block: Row): TextBlock | undefined {
  if (block.type === 'text' && typeof block.text === 'string') return { type: 'text', text: block.text }
  if (block.type === 'thinking' && typeof block.thinking === 'string') return { type: 'reasoning', text: block.thinking }
  return undefined
}

function textBlocksOf(value: unknown): TextBlock[] {
  const blocks: TextBlock[] = []
  for (const raw of blocksOf(value)) {
    const block = asPlainObject(raw)
    if (block === null) continue
    const text = textOf(block)
    if (text !== undefined) blocks.push(text)
  }
  return blocks
}

function systemPromptBlocksOf(value: unknown): TextBlock[] {
  const values = typeof value === 'string' ? [value] : value
  if (!Array.isArray(values)) return []
  const blocks: TextBlock[] = []
  for (const raw of values) {
    const text = stringOf(raw)
    if (text !== undefined) blocks.push({ type: 'text', text })
  }
  return blocks
}

function usageOf(value: unknown): Usage | undefined {
  const row = asPlainObject(value)
  if (row === null) return undefined
  let usage: Usage | undefined
  for (const [native, canonical] of USAGE_KEYS) {
    const count = row[native]
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) {
      usage ??= {}
      usage[canonical] = count
    }
  }
  return usage
}

function toolOf(block: Row): ToolBlock | undefined {
  if (block.type !== 'tool_use') return undefined
  const id = stringOf(block.id)
  const name = stringOf(block.name)
  if (id === undefined || name === undefined) return undefined
  return { type: 'tool-call', id, name: TOOL_NAMES.get(name) ?? name, arguments: JSON.stringify(block.input ?? {}) }
}

function messageBlocks(event: CanonicalEvent): Block[] {
  const data = asPlainObject(event.data)
  const message = asPlainObject(data?.message) ?? data
  if (Array.isArray(message?.content)) return message.content as Block[]
  if (event.type === 'tool/call') {
    return [{ type: 'tool-call', id: data?.callId as string, name: data?.name as string, arguments: data?.arguments as string }]
  }
  return []
}

function clip(blocks: Block[], maxChars: number): ExternalContentResponse {
  const clipped: ExternalContentBlock[] = []
  let remaining = maxChars
  for (const block of blocks) {
    const text = block.type === 'tool-call' ? block.arguments : block.text
    if (remaining === 0) return { blocks: clipped, truncated: true }
    clipped.push({ kind: block.type, text: text.slice(0, remaining) })
    if (text.length > remaining) return { blocks: clipped, truncated: true }
    remaining -= text.length
  }
  return { blocks: clipped, truncated: false }
}

async function eventsOf(rows: AsyncIterable<Row>, fallbackTime: number, query?: ExternalContentQuery) {
  const events: CanonicalEvent[] = []
  const assistants = new Map<string, Assistant>()
  const surface: number[] = []
  const rowSeqs = new Map<string, number>()
  const pendingCli = new Map<string, PendingCliSubagent[]>()
  const emittedCatalog = new Set<string>()
  let compaction: { data: CompactionData; prefix: number } | undefined
  let lastSystemSeq: number | undefined
  let seq = 0
  let timestamp = fallbackTime
  let model: string | undefined
  let hasCustomTitle = false
  let turn = 0
  let step = 0

  function rememberRow(alias: string | undefined, current: number) {
    if (alias !== undefined && !rowSeqs.has(alias)) rowSeqs.set(alias, current)
  }

  function emit(
    type: string, data: CanonicalEvent['data'], surfaceOp?: CanonicalEvent['surfaceOp'],
    id?: string, alias?: string, sourceEventSeqs?: number[],
  ): boolean {
    const current = seq++
    if (surfaceOp === 'append' && type !== 'system/message') surface.push(current)
    if (surfaceOp !== undefined) rememberRow(alias, current)
    if (query !== undefined) {
      if (events.length > 0 || (query.seq !== undefined && query.seq !== current)
        || (query.nodeId !== undefined && query.nodeId !== id && query.nodeId !== alias)) return false
    }
    events.push({
      seq: current,
      timestamp,
      type,
      data,
      ...(surfaceOp === undefined ? {} : { surfaceOp }),
      ...(sourceEventSeqs === undefined ? {} : { sourceEventSeqs }),
    })
    return true
  }

  function summaryPlacement(text: TextBlock[]): { op: CanonicalEvent['surfaceOp']; shadowed?: number[] } {
    const boundary = compaction
    compaction = undefined
    if (boundary === undefined) return { op: 'append' }
    boundary.data.summary = text
    if (boundary.prefix <= 0) return { op: 'append' }
    const shadowed = surface.splice(0, boundary.prefix, seq)
    const start = shadowed[0]
    const end = shadowed[shadowed.length - 1]
    boundary.data.shadowedSeqs = shadowed
    boundary.data.shadowedRange = { start, end }
    return { op: { op: 'replace', startSeq: start, endSeq: end }, shadowed }
  }

  function assistantOf(row: Row, message: Row, uuid: string | undefined) {
    if (row.isApiErrorMessage === true || message.model === '<synthetic>') return
    const nativeId = stringOf(message.id)
    const id = nativeId ?? uuid ?? `claude-${seq}`
    let assistant = assistants.get(id)
    const usage = usageOf(message.usage)
    if (assistant === undefined) {
      const nextModel = stringOf(message.model) ?? model ?? ''
      const provider = nextModel.startsWith('claude-') ? 'anthropic' : ''
      if (nextModel !== '' && nextModel !== model) {
        emit('request/header', { header: { config: { model: nextModel, provider } }, reason: model === undefined ? 'initial' : 'change' })
        model = nextModel
      }
      const data: AssistantData = {
        turn,
        step: step++,
        message: { id, role: 'assistant', source: { kind: 'model', model: nextModel, provider }, content: [] },
        stream: [],
        ...(usage === undefined ? {} : { usage }),
      }
      assistant = { seq, turn: data.turn, step: data.step, indices: new Set(), calls: new Set() }
      if (emit('assistant/message', data, 'append', id, uuid)) assistant.data = data
      assistants.set(id, assistant)
    } else {
      rememberRow(uuid, assistant.seq)
      if (assistant.data !== undefined && usage !== undefined) assistant.data.usage = { ...assistant.data.usage, ...usage }
    }

    const index = row.apiBlockIndex
    const indexed = typeof index === 'number' && Number.isSafeInteger(index) && index >= 0
    for (const [offset, raw] of blocksOf(message.content).entries()) {
      const block = asPlainObject(raw)
      if (block === null) continue
      const tool = toolOf(block)
      const content = tool ?? textOf(block)
      if (content === undefined) continue
      if (indexed) {
        const position = index + offset
        if (assistant.indices.has(position)) continue
        assistant.indices.add(position)
      }
      if (tool !== undefined) {
        if (assistant.calls.has(tool.id)) continue
        assistant.calls.add(tool.id)
        const { id: callId, name, arguments: args } = tool
        const cliTasks = cliSubagentTasksOf(name, args, timestamp)
        if (cliTasks.length > 0) pendingCli.set(callId, cliTasks)
        emit('tool/call', { turn: assistant.turn, step: assistant.step, callId, name, arguments: args }, undefined, callId)
      }
      assistant.data?.message.content.push(content)
    }
  }

  for await (const row of rows) {
    timestamp = timestampOf(row.timestamp) ?? timestamp
    const uuid = stringOf(row.uuid)
    const message = asPlainObject(row.message)
    if (row.type === 'assistant' && message !== null) {
      assistantOf(row, message, uuid)
    } else if (row.type === 'user' || row.type === 'tool_result') {
      const content = row.type === 'user' ? message?.content : [{ ...row, type: 'tool_result' }]
      const text = textBlocksOf(content)
      const id = uuid ?? `claude-${seq}`
      if (text.length > 0) {
        if (row.isCompactSummary === true || row.isMeta === true) {
          const summary = row.isCompactSummary === true
          const form = summary ? 'recall' : 'context'
          const placement = summary ? summaryPlacement(text) : { op: 'append' as const }
          emit('developer/message', { turn, step, message: { id, role: 'developer', source: { kind: 'plugin', plugin: 'claude', form }, content: text } },
            placement.op, id, uuid, placement.shadowed)
        } else {
          compaction = undefined
          turn++
          step = 0
          emit('user/message', { id, role: 'user', source: { kind: 'user' }, content: text }, 'append', id, uuid)
        }
      }
      for (const raw of blocksOf(content)) {
        const block = asPlainObject(raw)
        if (block?.type !== 'tool_result') continue
        const callId = stringOf(block.tool_use_id)
        if (callId === undefined) continue
        const resultBlocks = textBlocksOf(block.content)
        emit('tool/result', {
          turn,
          step: Math.max(0, step - 1),
          message: {
            id: `${id}:${callId}`,
            role: 'tool',
            source: { kind: 'tool', callId },
            toolCallId: callId,
            content: resultBlocks,
            ...(block.is_error === true ? { isError: true } : {}),
          },
        }, 'append', `${id}:${callId}`, uuid)
        const cliTasks = pendingCli.get(callId)
        if (cliTasks !== undefined) {
          pendingCli.delete(callId)
          for (const catalog of cliSubagentCatalogsOf(cliTasks, resultBlocks.map(item => item.text).join('\n'))) {
            if (emittedCatalog.has(catalog.childId)) continue
            emittedCatalog.add(catalog.childId)
            emit('subagent/catalog', { ...catalog })
          }
        }
      }
    } else if (row.type === 'attachment') {
      const attachment = asPlainObject(row.attachment)
      if (attachment?.type === 'prompt_snapshot') {
        const content = systemPromptBlocksOf(attachment.systemPrompt)
        if (content.length > 0) {
          const id = uuid ?? `claude-${seq}`
          const op: CanonicalEvent['surfaceOp'] = lastSystemSeq === undefined
            ? 'append'
            : { op: 'replace', startSeq: lastSystemSeq, endSeq: lastSystemSeq }
          const emittedSeq = seq
          emit('system/message', { message: { id, role: 'system', source: { kind: 'claude' }, content } }, op, id, uuid)
          lastSystemSeq = emittedSeq
        }
      }
    } else if (row.type === 'system' && row.subtype === 'compact_boundary') {
      const metadata = asPlainObject(row.compactMetadata)
      const preTokens = metadata?.preTokens
      const preserved = asPlainObject(metadata?.preservedSegment)
      const head = stringOf(preserved?.headUuid)
      const logical = stringOf(row.logicalParentUuid)
      const prefix = head !== undefined
        ? surface.indexOf(rowSeqs.get(head) ?? -1)
        : preserved === null && row.parentUuid === null && logical !== undefined ? surface.indexOf(rowSeqs.get(logical) ?? -1) + 1 : 0
      const data: CompactionData = {
        compactionId: uuid ?? `claude-${seq}`,
        ...(typeof preTokens === 'number' && Number.isSafeInteger(preTokens) && preTokens >= 0 ? { preTokens } : {}),
      }
      compaction = { data, prefix }
      emit('compaction/summary', data)
    } else {
      const title = titleOf(row)
      if (title !== undefined && (row.type === 'custom-title' || !hasCustomTitle)) {
        hasCustomTitle ||= row.type === 'custom-title'
        emit('session/title', { title, source: { kind: hasCustomTitle ? 'user' : 'fallback' }, messageSeqs: [] })
      }
    }
    const selected = events.at(0)
    if (query !== undefined && selected !== undefined && selected.type !== 'assistant/message') break
  }
  return events
}

export function createClaudeAdapter(): HarnessAdapter {
  return {
    harness: 'claude',
    version: 3,
    discover: config => discover(config.root),
    async stat(session) {
      const path = pathOf(session)
      const stat = path === null ? null : await fileStat(path)
      return stat === null ? null : { revision: revisionOf(stat) }
    },
    async readEvents(session, options) {
      const path = pathOf(session)
      if (path === null) return null
      return withTranscript(path, async (file, stat) => ({
        revision: revisionOf(stat),
        events: await eventsOf(rowsOf(file, 0, stat.size, true, options?.signal), session.meta.createdAt),
      }), options?.signal)
    },
    async readContent(session, query) {
      const path = pathOf(session)
      if (path === null || (query.seq === undefined && query.nodeId === undefined)
        || !Number.isSafeInteger(query.maxChars) || query.maxChars <= 0) return null
      return withTranscript(path, async (file, stat) => {
        const events = await eventsOf(rowsOf(file, 0, stat.size, true), session.meta.createdAt, query)
        const event = events.at(0)
        if (event === undefined) return null
        const blocks = messageBlocks(event)
        return blocks.length === 0 ? null : clip(blocks, query.maxChars)
      })
    },
  }
}
