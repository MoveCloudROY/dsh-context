import { constants, type Stats } from 'node:fs'
import { lstat, open, readdir, realpath, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { asPlainObject, stringOf } from '../../shared/decode'
import { isExternalSessionId, type ExternalContentBlock } from '../../shared/external'
import { parseCallArgs } from '../../shared/fileOps'
import { familyVendorOf } from '../../shared/priceIdentity'
import { cliSubagentCatalogsOf, cliSubagentTasksOf, type PendingCliSubagent } from '../cliSubagents'
import type { CanonicalEvent, DiscoveredExternalSession, ExternalContentQuery, HarnessAdapter } from './types'

type Json = CanonicalEvent['data']
type RecordValue = Record<string, unknown>
type EventData = Omit<CanonicalEvent, 'seq'>
type Content = { type: 'text' | 'reasoning'; text: string; derived?: true }
  | { type: 'image' }
  | { type: 'tool-call'; id: string; name: string; arguments: string }

type AssistantData = {
  turn: number
  step: number
  message: { role: 'assistant'; content: Content[] }
  stream: []
  usage?: ReturnType<typeof normalizedUsage>
}

interface ToolCall {
  callId: string
  name: string
  arguments: string
  rawArguments?: string
}

const ARCHIVED = /^(?!auth)[^/\\:]+\.jsonl$/iu
const ROLLOUT = /^rollout-[^/\\:]+\.jsonl$/u
const YEAR = /^\d{4}$/u
const MONTH = /^(?:0[1-9]|1[0-2])$/u
const DAY = /^(?:0[1-9]|[12]\d|3[01])$/u
const SHELL_TOOLS = new Set(['exec_command', 'shell_command', 'shell'])
const MAX_LINE_BYTES = 16 * 1024 * 1024
const optionalOpenFlags: Partial<Pick<typeof constants, 'O_NOFOLLOW' | 'O_NONBLOCK'>> = constants

function isRollout(path: string): boolean {
  if (!isAbsolute(path) || resolve(path) !== path) return false
  const dir = dirname(path)
  const file = basename(path)
  if (basename(dir) === 'archived_sessions') return ARCHIVED.test(file)
  const month = dirname(dir)
  const year = dirname(month)
  return ROLLOUT.test(file) && DAY.test(basename(dir)) && MONTH.test(basename(month))
    && YEAR.test(basename(year)) && basename(dirname(year)) === 'sessions'
}

function revisionOf(stats: Stats): string {
  return [stats.size, stats.mtimeMs, stats.ino, stats.dev, stats.ctimeMs].join(':')
}

async function rolloutStats(path: string): Promise<Stats | null> {
  if (!isRollout(path)) return null
  const dir = dirname(path)
  if (relative(dir, await realpath(dir)) !== '') return null
  const stats = await lstat(path)
  return stats.isFile() && stats.nlink === 1 ? stats : null
}

async function withRollout<T>(
  path: string,
  read: (handle: FileHandle, stats: Stats) => Promise<T>,
): Promise<T | null> {
  try {
    const expected = await rolloutStats(path)
    if (expected === null) return null
    const handle = await open(path, constants.O_RDONLY | (optionalOpenFlags.O_NOFOLLOW ?? 0) | (optionalOpenFlags.O_NONBLOCK ?? 0))
    try {
      const stats = await handle.stat()
      if (!stats.isFile() || stats.nlink !== 1 || stats.dev !== expected.dev || stats.ino !== expected.ino) return null
      const value = await read(handle, stats)
      return revisionOf(await lstat(path)) === revisionOf(stats) ? value : null
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

async function* entries(path: string, pattern: RegExp, directory: boolean): AsyncGenerator<string> {
  try {
    if (!(await lstat(path)).isDirectory()) return
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (pattern.test(entry.name) && (directory ? entry.isDirectory() : entry.isFile())) yield join(path, entry.name)
    }
  } catch {
    return
  }
}

async function* rolloutPaths(root: string): AsyncGenerator<string> {
  for await (const year of entries(join(root, 'sessions'), YEAR, true)) {
    for await (const month of entries(year, MONTH, true)) {
      for await (const day of entries(month, DAY, true)) {
        yield* entries(day, ROLLOUT, false)
      }
    }
  }
  yield* entries(join(root, 'archived_sessions'), ARCHIVED, false)
}

function parseRow(parts: Buffer[], length: number): { type: string; timestamp: number | undefined; payload: RecordValue } | null {
  if (length > MAX_LINE_BYTES) return null
  const line = (parts.length === 1 ? parts[0] : Buffer.concat(parts, length)).toString('utf8')
  try {
    const raw: unknown = JSON.parse(line, (_key, value: unknown) =>
      typeof value === 'number' && !Number.isFinite(value) ? null : value)
    const row = asPlainObject(raw)
    const payload = asPlainObject(row?.payload)
    const type = stringOf(row?.type)
    return payload === null || type === undefined ? null : { type, timestamp: timestampOf(row?.timestamp), payload }
  } catch {
    return null
  }
}

function timestampOf(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const time = Date.parse(value)
  return Number.isFinite(time) ? time : undefined
}

async function* rows(handle: FileHandle, size: number, signal?: AbortSignal): AsyncGenerator<NonNullable<ReturnType<typeof parseRow>>> {
  signal?.throwIfAborted()
  if (size === 0) return
  const input = handle.createReadStream({ end: size - 1, start: 0, autoClose: false })
  const parts: Buffer[] = []
  let length = 0
  try {
    for await (const chunk of input as AsyncIterable<Buffer>) {
      signal?.throwIfAborted()
      let start = 0
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start)
        const end = newline === -1 ? chunk.length : newline
        if (length <= MAX_LINE_BYTES) {
          length += end - start
          if (length <= MAX_LINE_BYTES) parts.push(chunk.subarray(start, end))
          else parts.length = 0
        }
        if (newline === -1) break
        const row = parseRow(parts, length)
        parts.length = 0
        length = 0
        start = end + 1
        if (row !== null) yield row
      }
    }
    if (parts.length > 0) {
      const row = parseRow(parts, length)
      if (row !== null) yield row
    }
  } finally {
    input.destroy()
  }
}

function sessionIdOf(payload: RecordValue) {
  const nativeId = stringOf(payload.id) ?? stringOf(payload.session_id)
  const id = `ext:codex:${nativeId ?? ''}`
  return isExternalSessionId(id) ? id : null
}

async function readMeta(path: string): Promise<DiscoveredExternalSession | null> {
  return await withRollout(path, async (handle, stats) => {
    for await (const { type, timestamp, payload } of rows(handle, stats.size)) {
      if (type !== 'session_meta') continue
      const id = sessionIdOf(payload)
      if (id === null) continue
      const mtime = Math.trunc(stats.mtimeMs)
      const createdAt = timestampOf(payload.timestamp) ?? timestamp ?? (stats.birthtimeMs > 0 ? Math.trunc(stats.birthtimeMs) : mtime)
      const cwd = stringOf(payload.cwd)
      const title = stringOf(payload.title) ?? stringOf(payload.thread_name)
      return {
        ref: path,
        meta: {
          id,
          createdAt,
          updatedAt: Math.max(createdAt, mtime),
          fidelity: 'full',
          cotFidelity: 'summary',
          ...(cwd === undefined ? {} : { cwd }),
          ...(title === undefined ? {} : { title }),
        },
      }
    }
    return null
  })
}

function contentOf(value: unknown, summary = false): Content[] {
  if (typeof value === 'string') return [{ type: summary ? 'reasoning' : 'text', text: value }]
  if (!Array.isArray(value)) return []
  const blocks: Content[] = []
  for (const entry of value) {
    const block = asPlainObject(entry)
    const type = block?.type
    const text = stringOf(block?.text)
    if (summary) {
      if (type === 'summary_text' && text !== undefined) blocks.push({ type: 'reasoning', text })
    } else if (type === 'input_image' || type === 'output_image') {
      blocks.push({ type: 'image' })
    } else if ((type === 'input_text' || type === 'output_text' || type === 'text') && text !== undefined) {
      blocks.push({ type: 'text', text })
    }
  }
  return blocks
}

function addTools(tools: Map<string, Json>, value: unknown, namespace = ''): void {
  if (!Array.isArray(value)) return
  for (const entry of value) {
    const tool = asPlainObject(entry)
    const name = stringOf(tool?.name)
    if (name === undefined || tool === null) continue
    if (tool.type === 'namespace' && namespace === '') addTools(tools, tool.tools, name + '.')
    else tools.set(namespace + name, { ...tool, name: namespace + name })
  }
}

function countOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function tokensOf(value: unknown) {
  const usage = asPlainObject(value)
  const input = countOf(usage?.input_tokens)
  const cacheRead = countOf(usage?.cached_input_tokens)
  const cacheWrite = countOf(usage?.cache_write_input_tokens)
  const output = countOf(usage?.output_tokens)
  const reasoning = countOf(usage?.reasoning_output_tokens)
  if ([input, cacheRead, cacheWrite, output, reasoning].every(count => count === undefined)) return null
  return [input ?? 0, cacheRead ?? 0, cacheWrite ?? 0, output ?? 0, reasoning ?? 0] as const
}

type Tokens = NonNullable<ReturnType<typeof tokensOf>>

function normalizedUsage([input, cacheRead, cacheWrite, output, reasoning]: Tokens) {
  return {
    inputTokens: Math.max(0, input - cacheRead - cacheWrite),
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
    reasoningTokens: reasoning,
  }
}

class UsageLedger {
  private readonly responses = new Set<string>()
  private readonly totals = new Set<string>()
  private previous: { durable: boolean; counts: string } | undefined

  accept(payload: RecordValue, durable: boolean, hasResponse: boolean): Tokens | null {
    const info = asPlainObject(payload.info)
    const counts = tokensOf(durable ? payload.usage : info?.last_token_usage)
    if (counts === null) return null
    const id = stringOf(payload.response_id) ?? stringOf(info?.response_id)
    const total = tokensOf(durable ? payload.thread_token_usage : info?.total_token_usage)?.join(':')
    if (id !== undefined) {
      if (this.responses.has(id)) return null
      this.responses.add(id)
    }
    if (total !== undefined) {
      if (this.totals.has(total)) return null
      this.totals.add(total)
    }
    const key = counts.join(':')
    if (!hasResponse && this.previous?.durable !== durable && this.previous?.counts === key) {
      this.previous = undefined
      return null
    }
    this.previous = { durable, counts: key }
    return counts
  }

  startTurn(): void {
    this.previous = undefined
  }
}

function codexToolCall(item: RecordValue): ToolCall | null {
  const callId = stringOf(item.call_id)
  const nativeName = stringOf(item.name)
  if (callId === undefined || callId === '__proto__' || nativeName === undefined) return null
  const raw = item.type === 'custom_tool_call' ? item.input : item.arguments
  if (typeof raw !== 'string') return null
  const namespace = stringOf(item.namespace)
  if (namespace !== undefined) return { callId, name: namespace + '.' + nativeName, arguments: raw }
  if (SHELL_TOOLS.has(nativeName)) {
    const args = parseCallArgs(raw)
    const command = stringOf(args?.cmd)
    return {
      callId,
      name: 'bash',
      ...(command === undefined ? { arguments: raw } : { arguments: JSON.stringify({ ...args, command }), rawArguments: raw }),
    }
  }
  return { callId, name: nativeName === 'view_image' ? 'read_image' : nativeName, arguments: raw }
}

function toolOutput(item: RecordValue) {
  const callId = stringOf(item.call_id)
  if (callId === undefined || callId === '__proto__') return null
  const output = asPlainObject(item.output)
  const content = contentOf(output?.content ?? item.output)
  const first = content.at(0)
  const exit = first?.type === 'text' && first.text.startsWith('Chunk ID: ')
    ? /^Process exited with code (\d+)$/mu.exec(first.text)?.[1]
    : undefined
  if (exit !== undefined) content.push({ type: 'text', text: `[exit code: ${exit}]`, derived: true })
  return {
    role: 'tool',
    toolCallId: callId,
    source: { kind: 'tool', callId },
    content,
    ...(item.is_error === true || output?.success === false || (exit !== undefined && exit !== '0') ? { isError: true } : {}),
  }
}

class RolloutFold {
  private turn = 0
  private step = 0
  private turnId: string | undefined
  private task: 'untracked' | 'open' | 'closed' = 'untracked'
  private contextWindow: number | undefined
  private config: Record<string, string> = {}
  private explicitProvider = false
  private readonly tools = new Map<string, Json>()
  private hasHeader = false
  private readonly ledger = new UsageLedger()
  private assistant: Content[] = []
  private assistantAt: number | undefined
  private lastResponse: AssistantData | undefined
  private afterResponse: EventData[] = []
  private hasResult = false
  private pending: EventData[] = []
  private readonly pendingCli = new Map<string, PendingCliSubagent[]>()
  private readonly emittedCatalog = new Set<string>()

  private emit(timestamp: number, type: string, data: Json, surfaceOp?: 'append'): void {
    this.pending.push({ timestamp, type, data, ...(surfaceOp === undefined ? {} : { surfaceOp }) })
  }

  private header(timestamp: number): void {
    this.emit(timestamp, 'request/header', {
      header: { config: this.config, ...(this.tools.size === 0 ? {} : { tools: Array.from(this.tools.values()) }) },
      reason: this.hasHeader ? 'change' : 'initial',
    })
    this.hasHeader = true
  }

  private context(timestamp: number, value: unknown): void {
    const contextWindow = countOf(value)
    if (contextWindow === undefined || contextWindow === 0 || contextWindow === this.contextWindow) return
    this.contextWindow = contextWindow
    this.emit(timestamp, 'request/context', { contextWindow })
  }

  private turnOf(id: unknown): void {
    this.turnId = stringOf(id)
    this.turn++
    this.step = 0
    if (this.task === 'closed') this.task = 'untracked'
    this.lastResponse = undefined
    this.ledger.startTurn()
  }

  private finishResponse(timestamp: number, usage: Tokens | null = null): void {
    if (this.assistant.length === 0 && usage === null) return
    const responseAt = this.assistantAt ?? timestamp
    const response: AssistantData = {
      turn: this.turn,
      step: this.step++,
      message: { role: 'assistant', content: this.assistant },
      stream: [],
      ...(usage === null ? {} : { usage: normalizedUsage(usage) }),
    }
    this.lastResponse = response
    this.emit(responseAt, 'assistant/message', response, 'append')
    for (const event of this.afterResponse) this.pending.push({ ...event, timestamp: Math.max(responseAt, event.timestamp) })
    this.assistant = []
    this.assistantAt = undefined
    this.afterResponse = []
    this.hasResult = false
  }

  private addAssistant(timestamp: number, blocks: readonly Content[]): void {
    if (blocks.length === 0) return
    if (this.hasResult) this.finishResponse(timestamp)
    this.assistantAt = timestamp
    for (const block of blocks) this.assistant.push(block)
  }

  private message(timestamp: number, item: RecordValue): void {
    const content = contentOf(item.content)
    if (item.role === 'assistant') {
      this.addAssistant(timestamp, content)
      return
    }
    if (item.role !== 'user' && item.role !== 'developer' && item.role !== 'system') return
    this.finishResponse(timestamp)
    if (item.role === 'system') {
      this.emit(timestamp, 'system/message', { message: { role: 'system', content } }, 'append')
      return
    }
    const injected = content.length > 0 && content.every(block =>
      block.type === 'text' && /^(?:<environment_context>|# AGENTS\.md instructions for )/u.test(block.text))
    if (item.role === 'developer' || injected) {
      this.emit(timestamp, 'developer/message', { message: { role: 'developer', content } }, 'append')
      return
    }
    if (this.task !== 'open' && this.turnId === undefined) this.turnOf(undefined)
    this.emit(timestamp, 'user/message', { role: 'user', source: { kind: 'user' }, content }, 'append')
  }

  private response(timestamp: number, item: RecordValue): void {
    switch (item.type) {
      case 'additional_tools':
        this.finishResponse(timestamp)
        addTools(this.tools, item.tools)
        this.header(timestamp)
        return
      case 'message':
        this.message(timestamp, item)
        return
      case 'reasoning':
        this.addAssistant(timestamp, contentOf(item.summary, true))
        return
      case 'function_call':
      case 'custom_tool_call': {
        const call = codexToolCall(item)
        if (call === null) return
        const { callId, name, rawArguments } = call
        const cliTasks = cliSubagentTasksOf(name, call.arguments, timestamp)
        if (cliTasks.length > 0) this.pendingCli.set(callId, cliTasks)
        this.addAssistant(timestamp, [{ type: 'tool-call', id: callId, name, arguments: rawArguments ?? call.arguments }])
        this.afterResponse.push({ timestamp, type: 'tool/call', data: { turn: this.turn, step: this.step, ...call } })
        return
      }
      default: {
        if (typeof item.type !== 'string' || !item.type.endsWith('_output')) return
        const message = toolOutput(item)
        if (message === null) return
        const data = { message, turn: this.turn, step: Math.max(0, this.step - 1) }
        const cliTasks = this.pendingCli.get(message.toolCallId)
        const catalogs: EventData[] = []
        if (cliTasks !== undefined) {
          this.pendingCli.delete(message.toolCallId)
          const text = message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
          for (const found of cliSubagentCatalogsOf(cliTasks, text)) {
            if (this.emittedCatalog.has(found.childId)) continue
            this.emittedCatalog.add(found.childId)
            catalogs.push({ timestamp, type: 'subagent/catalog', data: { ...found } })
          }
        }
        if (this.assistant.length === 0) {
          this.emit(timestamp, 'tool/result', data, 'append')
          for (const catalog of catalogs) this.pending.push(catalog)
        } else {
          this.hasResult = true
          this.afterResponse.push({ timestamp, type: 'tool/result', data: { ...data, step: this.step }, surfaceOp: 'append' })
          for (const catalog of catalogs) this.afterResponse.push(catalog)
        }
      }
    }
  }

  private usage(timestamp: number, payload: RecordValue, durable: boolean): void {
    const usage = this.ledger.accept(payload, durable, this.assistant.length > 0)
    this.context(timestamp, asPlainObject(payload.info)?.model_context_window)
    if (usage === null) return
    const response = this.lastResponse
    if (this.assistant.length === 0 && response !== undefined) {
      if (response.usage === undefined) {
        response.usage = normalizedUsage(usage)
        return
      }
      if (!durable && this.task === 'closed') return
    }
    this.finishResponse(timestamp, usage)
  }

  accept(timestamp: number, type: string, payload: RecordValue): EventData[] {
    if (type === 'session_meta') {
      const provider = stringOf(payload.model_provider)
      this.explicitProvider = provider !== undefined
      this.config = { provider: provider ?? 'openai' }
      const instructions = stringOf(asPlainObject(payload.base_instructions)?.text) ?? stringOf(payload.base_instructions)
      if (instructions !== undefined) {
        this.emit(timestamp, 'system/message', { message: { role: 'system', content: contentOf(instructions) } }, 'append')
      }
      this.context(timestamp, payload.context_window)
      this.header(timestamp)
    } else if (type === 'turn_context') {
      this.finishResponse(timestamp)
      const turnId = stringOf(payload.turn_id)
      if (turnId !== undefined && turnId !== this.turnId) this.turnOf(turnId)
      const model = stringOf(payload.model)
      const provider = stringOf(payload.model_provider)
      if (provider !== undefined) this.explicitProvider = true
      const nextProvider = provider ?? (this.explicitProvider || model === undefined ? undefined : (familyVendorOf(model) ?? 'openai'))
      const reasoningEffort = stringOf(payload.effort)
      const { reasoningEffort: _priorEffort, ...config } = this.config
      this.config = {
        ...config,
        ...(model === undefined ? {} : { model }),
        ...(nextProvider === undefined ? {} : { provider: nextProvider }),
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      }
      this.header(timestamp)
    } else if (type === 'response_item') {
      this.response(timestamp, payload)
    } else if (type === 'token_usage_record') {
      this.usage(timestamp, payload, true)
    } else if (type === 'event_msg') {
      if (payload.type === 'token_count') {
        this.usage(timestamp, payload, false)
      } else if (payload.type === 'task_started') {
        this.finishResponse(timestamp)
        this.turnOf(payload.turn_id)
        this.task = 'open'
        this.emit(timestamp, 'step/start', { turn: this.turn, step: this.step })
        this.context(timestamp, payload.model_context_window)
      } else if (payload.type === 'task_complete') {
        this.finishResponse(timestamp)
        this.task = 'closed'
        this.emit(timestamp, 'step/end', { turn: this.turn, step: Math.max(0, this.step - 1) })
      }
    }
    return this.drain()
  }

  finish(timestamp: number): EventData[] {
    this.finishResponse(timestamp)
    return this.drain()
  }

  private drain(): EventData[] {
    const result = this.pending
    this.pending = []
    return result
  }
}

async function* events(
  handle: FileHandle, stats: Stats, session: DiscoveredExternalSession, signal?: AbortSignal,
): AsyncGenerator<CanonicalEvent> {
  const fold = new RolloutFold()
  let timestamp = session.meta.createdAt
  let seq = 0
  let admitted = false
  for await (const row of rows(handle, stats.size, signal)) {
    if (!admitted) {
      if (row.type !== 'session_meta' || sessionIdOf(row.payload) !== session.meta.id) continue
      admitted = true
    }
    timestamp = row.timestamp ?? timestamp
    for (const event of fold.accept(timestamp, row.type, row.payload)) yield { seq: seq++, ...event }
  }
  for (const event of fold.finish(timestamp)) yield { seq: seq++, ...event }
}

function seqOf({ seq, nodeId }: ExternalContentQuery): number | undefined {
  if (nodeId === undefined) return seq
  const match = /^n?(\d+)$/u.exec(nodeId)
  if (match === null) return undefined
  const nodeSeq = Number(match[1])
  return seq === undefined || seq === nodeSeq ? nodeSeq : undefined
}

function contentResponse(event: CanonicalEvent, maxChars: number) {
  const data = asPlainObject(event.data)
  const message = asPlainObject(data?.message) ?? data
  const source = event.type === 'tool/call'
    ? [{ type: 'tool-call', arguments: data?.rawArguments ?? data?.arguments }]
    : message?.content
  const blocks: ExternalContentBlock[] = []
  let remaining = maxChars
  if (Array.isArray(source)) {
    for (const value of source) {
      const block = asPlainObject(value)
      const kind = stringOf(block?.type)
      const text = stringOf(block?.text) ?? stringOf(block?.arguments)
      if (kind === undefined || text === undefined || block?.derived === true) continue
      if (remaining === 0) return { blocks, truncated: true }
      blocks.push({ kind, text: text.slice(0, remaining) })
      if (text.length > remaining) return { blocks, truncated: true }
      remaining -= text.length
    }
  }
  return blocks.length === 0 ? null : { blocks, truncated: false }
}

export function createCodexAdapter(): HarnessAdapter {
  return {
    harness: 'codex',
    version: 2,
    async discover({ root }) {
      const sessions = new Map<string, DiscoveredExternalSession>()
      const path = await realpath(resolve(root.trim() || join(homedir(), '.codex'))).catch(() => null)
      if (path === null) return []
      for await (const rollout of rolloutPaths(path)) {
        const session = await readMeta(rollout)
        if (session === null) continue
        const previous = sessions.get(session.meta.id)
        if (previous === undefined || session.meta.updatedAt > previous.meta.updatedAt) sessions.set(session.meta.id, session)
      }
      return Array.from(sessions.values())
    },
    async stat({ ref }) {
      try {
        const stats = await rolloutStats(ref)
        return stats === null ? null : { revision: revisionOf(stats) }
      } catch {
        return null
      }
    },
    async readEvents(session, options) {
      const signal = options?.signal
      if (signal?.aborted === true) return null
      return await withRollout(session.ref, async (handle, stats) => {
        const log: CanonicalEvent[] = []
        for await (const event of events(handle, stats, session, signal)) log.push(event)
        signal?.throwIfAborted()
        return log.length === 0 ? null : { events: log, revision: revisionOf(stats) }
      })
    },
    async readContent(session, query) {
      const seq = seqOf(query)
      if (seq === undefined || !Number.isSafeInteger(seq) || seq < 0
        || !Number.isSafeInteger(query.maxChars) || query.maxChars <= 0) return null
      return await withRollout(session.ref, async (handle, stats) => {
        for await (const event of events(handle, stats, session)) {
          if (event.seq === seq) return contentResponse(event, query.maxChars)
        }
        return null
      })
    },
  }
}
