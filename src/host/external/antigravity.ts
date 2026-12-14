import { constants, type Stats } from 'node:fs'
import { lstat, open, opendir, realpath, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { asPlainObject, stringOf } from '../../shared/decode'
import { type ExternalContentBlock, type ExternalContentResponse, type ExternalSessionId, isExternalSessionId } from '../../shared/external'
import { familyVendorOf } from '../../shared/priceIdentity'
import {
  antigravityTaskFinishOf,
  antigravityTaskStartOf,
  cliSubagentCatalogsOf,
  cliSubagentTasksOf,
  type PendingCliSubagent,
} from '../cliSubagents'
import type { CanonicalEvent, DiscoveredExternalSession, ExternalContentQuery, HarnessAdapter } from './types'

const SOURCE = 'antigravity'
const TRANSCRIPT = 'transcript.jsonl'
const FULL_TRANSCRIPT = 'transcript_full.jsonl'
const TOOL_TIMES = /^(?:Created|Completed) At: [^\r\n]+\r?\n/
const USER_REQUEST = /^\s*<USER_REQUEST>([^]*?)<\/USER_REQUEST>(?=\s*(?:<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>|$))/u
const CONTENT_FIELDS = ['content', 'thinking', 'tool_calls'] as const
const MAX_LINE_CHARS = 8 * 1024 * 1024
const OPEN_FLAGS: { readonly O_NOFOLLOW?: number; readonly O_NONBLOCK?: number } = constants

type RecordValue = Record<string, unknown>
type ContentField = typeof CONTENT_FIELDS[number]
type TextBlock = { type: 'text' | 'reasoning'; text: string }
type Call = { type: 'tool-call'; id: string; name: string; arguments: string }

interface Row {
  line: number
  data: RecordValue
}

interface Entry {
  event: CanonicalEvent
  row: Row
  content?: { id: string; call?: number }
}

interface PlannerStep {
  row: Row
  step: number
  startedAt: number
  calls: readonly (Call | null)[]
  remaining: number
  end: number
}

function sessionIdOf(nativeId: string): ExternalSessionId | undefined {
  const id: ExternalSessionId = `ext:${SOURCE}:${nativeId}`
  return isExternalSessionId(id) ? id : undefined
}

function transcriptOf({ ref, meta }: DiscoveredExternalSession): string | null {
  const logs = dirname(ref)
  const generated = dirname(logs)
  const id = sessionIdOf(basename(dirname(generated)))
  return resolve(ref) === ref && basename(ref) === TRANSCRIPT && basename(logs) === 'logs'
    && basename(generated) === '.system_generated' && id === meta.id ? ref : null
}

async function regularFile(path: string): Promise<Stats | null> {
  try {
    const info = await lstat(path)
    return info.isFile() && info.nlink === 1 && await realpath(path) === path ? info : null
  } catch {
    return null
  }
}

function revisionOf(info: Stats): string {
  return `${info.size}:${Math.trunc(info.mtimeMs)}:${info.ino}:${info.ctimeMs}:${info.dev}`
}

async function withTranscript<T>(path: string, read: (file: FileHandle, info: Stats) => Promise<T>): Promise<T | null> {
  try {
    const before = await regularFile(path)
    if (before === null) return null
    const file = await open(path, constants.O_RDONLY | (OPEN_FLAGS.O_NOFOLLOW ?? 0) | (OPEN_FLAGS.O_NONBLOCK ?? 0))
    try {
      const info = await file.stat()
      if (revisionOf(info) !== revisionOf(before)) return null
      const value = await read(file, info)
      const after = await regularFile(path)
      return after !== null && revisionOf(after) === revisionOf(info) ? value : null
    } finally {
      await file.close()
    }
  } catch {
    return null
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

async function* rowsOf(
  file: FileHandle,
  size: number,
  { signal, target }: { signal?: AbortSignal; target?: number } = {},
): AsyncGenerator<Row> {
  signal?.throwIfAborted()
  if (size === 0) return
  const input = file.createReadStream({ encoding: 'utf8', end: size - 1, autoClose: false })
  let line = 1
  let prefix: string | null = ''
  function rowOf(text: string): Row | null {
    const data = asPlainObject(parseJson(text))
    return data === null ? null : { line, data }
  }
  try {
    for await (const chunk of input as AsyncIterable<string>) {
      const parts = chunk.split('\n')
      for (let i = 0; i < parts.length; i++) {
        signal?.throwIfAborted()
        const selected = target === undefined || target === line
        const part = parts[i]
        if (selected && prefix !== null) prefix = prefix.length + part.length <= MAX_LINE_CHARS ? prefix + part : null
        if (i === parts.length - 1) break
        if (selected) {
          if (prefix !== null) {
            const row = rowOf(prefix)
            if (row !== null) yield row
          }
          if (target !== undefined) return
        }
        line++
        prefix = ''
      }
    }
    if (prefix) {
      const row = rowOf(prefix)
      if (row !== null) yield row
    }
  } finally {
    input.destroy()
  }
}

function dateOf(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const time = Date.parse(value)
  return Number.isFinite(time) ? time : undefined
}

function countOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function textBlocksOf(data: RecordValue, assistant: boolean): TextBlock[] {
  const thinking = assistant ? stringOf(data.thinking) : undefined
  const text = stringOf(data.content) ?? (assistant ? undefined : stringOf(data.error))
  const blocks: TextBlock[] = []
  if (thinking !== undefined) blocks.push({ type: 'reasoning', text: thinking })
  if (text !== undefined) {
    blocks.push({ type: 'text', text: data.type === 'USER_INPUT' ? USER_REQUEST.exec(text)?.[1].trim() || text : text })
  }
  return blocks
}

function callsOf(data: RecordValue): readonly unknown[] {
  return Array.isArray(data.tool_calls) ? data.tool_calls : []
}

function unescapeTruncatedJsonString(value: string): string {
  return value.replace(/\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/gu, (_match, hex: string | undefined, code: string) => {
    if (hex !== undefined) return String.fromCharCode(Number.parseInt(hex, 16))
    switch (code) {
      case 'n': return '\n'
      case 'r': return '\r'
      case 't': return '\t'
      case 'b': return '\b'
      case 'f': return '\f'
      default: return code
    }
  })
}

function argumentOf(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const parsed = parseJson(value)
  if (parsed !== undefined) return parsed
  return value.startsWith('"') ? unescapeTruncatedJsonString(value.slice(1)) : value
}

function toolArgsOf(raw: RecordValue): RecordValue {
  const args = asPlainObject(raw.args)
  if (args === null) return {}
  return Object.fromEntries(Object.entries(args).map(([key, value]) => [key, argumentOf(value)]))
}

function toolOf(raw: RecordValue, line: number, index: number): Call | null {
  const name = stringOf(raw.name)
  if (name === undefined) return null
  const args = toolArgsOf(raw)
  const id = `${SOURCE}:${line}:${index}`
  switch (name) {
    case 'run_command': {
      const { CommandLine, toolSummary, ...rest } = args
      return { type: 'tool-call', id, name: 'bash', arguments: JSON.stringify({ ...rest, command: CommandLine, description: toolSummary }) }
    }
    case 'read_file': {
      const { Path, ...rest } = args
      return { type: 'tool-call', id, name: 'read', arguments: JSON.stringify({ ...rest, path: Path }) }
    }
    case 'write_file': {
      const { Path, Content, ...rest } = args
      return { type: 'tool-call', id, name: 'write', arguments: JSON.stringify({ ...rest, path: Path, content: Content }) }
    }
    case 'edit_file': {
      const { Path, Target, Replacement, ...rest } = args
      return {
        type: 'tool-call',
        id,
        name: 'edit',
        arguments: JSON.stringify({ ...rest, path: Path, old_string: Target, new_string: Replacement }),
      }
    }
    default:
      return { type: 'tool-call', id, name, arguments: JSON.stringify(args) }
  }
}

function usageOf(data: RecordValue): Record<string, number> {
  const usage: Record<string, number> = {}
  const input = countOf(data.input_tokens)
  const cache = countOf(data.cache_read_tokens)
  const output = countOf(data.output_tokens)
  if (input !== undefined) usage.inputTokens = input
  if (cache !== undefined) usage.cacheReadTokens = cache
  if (output !== undefined) usage.outputTokens = output
  return usage
}

function resultBodyOf(text: string): string {
  let body = text
  for (let match = TOOL_TIMES.exec(body); match !== null; match = TOOL_TIMES.exec(body)) {
    body = body.slice(match[0].length)
  }
  return body
}

function commandMarkerOf(data: RecordValue, call: Call): string | undefined {
  if (call.name !== 'bash') return undefined
  if (data.status === 'RUNNING') return `started background job ${call.id}`
  const body = resultBodyOf(stringOf(data.content) ?? '')
  const exit = /^Command exited with code (\d+)\./.exec(body)
  return exit === null ? undefined : `[exit code: ${exit[1]}]`
}

function childrenOf(text: string): readonly unknown[] {
  const body = resultBodyOf(text)
  const wrapped = /^Created the following subagent:\s*(\{[^]*?^\})/m.exec(body)
  const record = asPlainObject(parseJson(wrapped?.[1] ?? body))
  if (record === null) return []
  return Array.isArray(record.agents) ? record.agents : [record]
}

async function* entriesOf(rows: AsyncIterable<Row>, fallbackTime: number): AsyncGenerator<Entry> {
  let seq = 0
  let turn = 0
  let lastStep = -1
  let lastTime: number | undefined
  let model: string | undefined
  let planner: PlannerStep | undefined
  const bgTasks = new Map<string, PendingCliSubagent[]>()
  const emittedCatalog = new Set<string>()
  function endStep(active: PlannerStep): Entry {
    return { row: active.row, event: { seq: seq++, timestamp: active.end, type: 'step/end', data: { turn, step: active.step } } }
  }
  for await (const row of rows) {
    const { data, line } = row
    const step = countOf(data.step_index) ?? Math.max(line - 1, lastStep + 1)
    if (step <= lastStep) continue
    lastStep = step
    const previousTime = lastTime
    const timestamp = dateOf(data.created_at) ?? previousTime ?? fallbackTime
    lastTime = planner === undefined ? timestamp : Math.max(timestamp, planner.end)
    const id = `${SOURCE}:${line}`
    function entry(type: string, payload: CanonicalEvent['data'], content?: Entry['content'], time = timestamp): Entry {
      const event: CanonicalEvent = { seq: seq++, timestamp: time, type, data: payload }
      return content === undefined ? { row, event } : { row, event: { ...event, ...(content.call === undefined ? { surfaceOp: 'append' } : {}) }, content }
    }

    if (data.type === 'PLANNER_RESPONSE') {
      if (planner !== undefined) yield endStep(planner)
      yield entry('step/start', { turn, step }, undefined, Math.min(previousTime ?? timestamp, timestamp))
      const nextModel = stringOf(data.model)
      if (nextModel !== undefined && nextModel !== model) {
        yield entry('request/header', { header: { config: { model: nextModel, provider: familyVendorOf(nextModel) ?? 'google' } }, reason: model === undefined ? 'initial' : 'change' })
        model = nextModel
      }
      const calls = callsOf(data).map((value, index) => {
        const raw = asPlainObject(value)
        return raw === null ? null : toolOf(raw, line, index)
      })
      const validCalls = calls.filter(call => call !== null)
      planner = { row, step, startedAt: timestamp, calls, remaining: validCalls.length, end: timestamp }
      const usage = usageOf(data)
      yield entry('assistant/message', {
        turn,
        step,
        stream: [],
        ...(Object.keys(usage).length === 0 ? {} : { usage }),
        message: { id, role: 'assistant', source: { kind: 'model' }, content: [...textBlocksOf(data, true), ...validCalls] },
      }, { id })
      for (const [index, call] of calls.entries()) {
        if (call === null) continue
        yield entry('tool/call', { turn, step, callId: call.id, name: call.name, arguments: call.arguments }, { id: call.id, call: index })
      }
      if (planner.remaining === 0) {
        yield endStep(planner)
        planner = undefined
      }
      continue
    }

    if (data.type === 'GENERIC' && planner !== undefined && data.source !== 'SYSTEM') {
      const index = step - planner.step - 1
      const call = planner.calls.at(index)
      if (call !== null && call !== undefined) {
        const text = stringOf(data.content) ?? ''
        const time = dateOf(/^Created At: [^\r\n]+\r?\nCompleted At: ([^\r\n]+)/.exec(text)?.[1]) ?? timestamp
        planner.end = Math.max(planner.end, time)
        lastTime = Math.max(timestamp, planner.end)
        const content = textBlocksOf(data, false)
        const marker = commandMarkerOf(data, call)
        if (marker !== undefined) content.push({ type: 'text', text: marker })
        yield entry('tool/result', {
          turn,
          step: planner.step,
          message: {
            id,
            role: 'tool',
            toolCallId: call.id,
            source: { kind: 'tool', callId: call.id },
            content,
            ...(data.status === 'ERROR' || stringOf(data.error) !== undefined ? { isError: true } : {}),
          },
        }, { id }, time)
        if (data.status === 'DONE' && (call.name === 'invoke_subagent' || call.name === 'swarm')) {
          const label = stringOf(asPlainObject(parseJson(call.arguments))?.Role) ?? call.name
          const seen = new Set<string>()
          for (const child of childrenOf(text)) {
            const record = asPlainObject(child)
            const nativeId = stringOf(record?.conversationId)
            const childId = nativeId === undefined ? undefined : sessionIdOf(nativeId)
            if (childId === undefined || seen.has(childId)) continue
            seen.add(childId)
            emittedCatalog.add(childId)
            const name = stringOf(record?.name) ?? label
            yield entry('subagent/catalog', { version: 3, childId, childCreatedAt: time, mode: 'external', label: name, name }, undefined, time)
          }
        } else {
          const cliTasks = cliSubagentTasksOf(call.name, call.arguments, planner.startedAt)
          if (cliTasks.length > 0) {
            if (data.status === 'RUNNING') {
              const taskId = antigravityTaskStartOf(text)
              if (taskId !== undefined) bgTasks.set(taskId, cliTasks)
            } else {
              for (const catalog of cliSubagentCatalogsOf(cliTasks, text)) {
                if (emittedCatalog.has(catalog.childId)) continue
                emittedCatalog.add(catalog.childId)
                yield entry('subagent/catalog', { ...catalog }, undefined, time)
              }
            }
          }
        }
        if (--planner.remaining === 0) {
          yield endStep(planner)
          planner = undefined
        }
        continue
      }
    }

    if (data.type !== 'GENERIC' && planner !== undefined) {
      yield endStep(planner)
      planner = undefined
    }
    if (data.type === 'USER_INPUT') {
      turn++
      yield entry('user/message', { id, role: 'user', source: { kind: 'user' }, content: textBlocksOf(data, false) }, { id })
    } else if (data.type === 'SYSTEM_MESSAGE' || data.type === 'GENERIC') {
      yield entry('developer/message', { turn, step, message: { id, role: 'developer', source: { kind: SOURCE }, content: textBlocksOf(data, false) } }, { id })
      if (data.type === 'SYSTEM_MESSAGE' && bgTasks.size > 0 && typeof data.content === 'string') {
        const finished = antigravityTaskFinishOf(data.content)
        const tasks = finished === undefined ? undefined : bgTasks.get(finished.taskId)
        if (finished !== undefined && tasks !== undefined) {
          bgTasks.delete(finished.taskId)
          for (const catalog of cliSubagentCatalogsOf(tasks, finished.body)) {
            if (emittedCatalog.has(catalog.childId)) continue
            emittedCatalog.add(catalog.childId)
            yield entry('subagent/catalog', { ...catalog }, undefined, timestamp)
          }
        }
      }
    }
  }
  if (planner !== undefined) yield endStep(planner)
}

function fieldIsTruncated(data: RecordValue, field: ContentField): boolean {
  return Array.isArray(data.truncated_fields) && data.truncated_fields.includes(field)
}

async function fullRowOf(path: string, target: Row): Promise<RecordValue | null> {
  return withTranscript(join(dirname(path), FULL_TRANSCRIPT), async (file, info) => {
    for await (const { data } of rowsOf(file, info.size, { target: target.line })) {
      const compact = target.data
      return data.type === compact.type && data.step_index === compact.step_index && data.created_at === compact.created_at
        ? data : null
    }
    return null
  })
}

function callContentOf(raw: unknown): ExternalContentBlock[] {
  const call = asPlainObject(raw)
  if (call === null) return []
  return [{ kind: 'tool-call', text: JSON.stringify({ name: call.name, args: toolArgsOf(call) }) }]
}

async function contentOf(path: string, { row, event, content }: Entry, maxChars: number): Promise<ExternalContentResponse> {
  const call = content?.call
  const assistant = event.type === 'assistant/message'
  const fields = call !== undefined ? ['tool_calls'] as const : assistant ? CONTENT_FIELDS : ['content'] as const
  const missing = fields.filter(field => fieldIsTruncated(row.data, field))
  const data = { ...row.data }
  let truncated = false
  if (missing.length > 0) {
    const full = await fullRowOf(path, row)
    for (const field of missing) {
      const value = full?.[field]
      if (full === null || fieldIsTruncated(full, field)
        || (field === 'tool_calls' ? !Array.isArray(value) || (call !== undefined && asPlainObject(value[call]) === null) : typeof value !== 'string')) {
        truncated = true
      } else {
        data[field] = value
      }
    }
  }

  const calls = callsOf(data)
  const blocks = call !== undefined ? callContentOf(calls[call]) : [
    ...textBlocksOf(data, assistant).map(block => ({ kind: block.type, text: block.text })),
    ...calls.flatMap(callContentOf),
  ]
  const clipped: ExternalContentBlock[] = []
  let remaining = maxChars
  for (const block of blocks) {
    if (remaining === 0) return { blocks: clipped, truncated: true }
    clipped.push({ kind: block.kind, text: block.text.slice(0, remaining) })
    if (block.text.length > remaining) return { blocks: clipped, truncated: true }
    remaining -= block.text.length
  }
  return { blocks: clipped, truncated }
}

export function createAntigravityAdapter(): HarnessAdapter {
  return {
    harness: SOURCE,
    version: 3,
    async discover(config) {
      const sessions: DiscoveredExternalSession[] = []
      try {
        const root = await realpath(resolve(config.root || join(homedir(), '.gemini', 'antigravity-cli', 'brain')))
        const dir = await opendir(root)
        for await (const child of dir) {
          if (!child.isDirectory()) continue
          const id = sessionIdOf(child.name)
          if (id === undefined) continue
          const ref = join(root, child.name, '.system_generated', 'logs', TRANSCRIPT)
          const meta = await withTranscript(ref, async (file, info) => {
            const updatedAt = Math.trunc(info.mtimeMs)
            let createdAt = info.birthtimeMs > 0 ? Math.trunc(info.birthtimeMs) : updatedAt
            for await (const { data } of rowsOf(file, info.size)) {
              const timestamp = dateOf(data.created_at)
              if (timestamp === undefined) continue
              createdAt = timestamp
              break
            }
            return { id, createdAt, updatedAt: Math.max(createdAt, updatedAt), fidelity: 'full', cotFidelity: 'plaintext' } as const
          })
          if (meta !== null) sessions.push({ meta, ref })
        }
      } catch {
        return sessions
      }
      return sessions
    },
    async stat(session) {
      const path = transcriptOf(session)
      const info = path === null ? null : await regularFile(path)
      return info === null ? null : { revision: revisionOf(info) }
    },
    async readEvents(session, options) {
      const path = transcriptOf(session)
      if (path === null || options?.signal?.aborted === true) return null
      return withTranscript(path, async (file, info) => {
        const events: CanonicalEvent[] = []
        const rows = rowsOf(file, info.size, { signal: options?.signal })
        for await (const { event } of entriesOf(rows, session.meta.createdAt)) events.push(event)
        options?.signal?.throwIfAborted()
        return { events, revision: revisionOf(info) }
      })
    },
    async readContent(session, query: ExternalContentQuery) {
      const path = transcriptOf(session)
      const { seq, nodeId, maxChars } = query
      if (path === null || (seq === undefined && nodeId === undefined) || !Number.isSafeInteger(maxChars) || maxChars <= 0) return null
      return withTranscript(path, async (file, info) => {
        for await (const entry of entriesOf(rowsOf(file, info.size), session.meta.createdAt)) {
          if (seq !== undefined && entry.event.seq > seq) break
          if (entry.content !== undefined && (seq === undefined || entry.event.seq === seq)
            && (nodeId === undefined || entry.content.id === nodeId)) return contentOf(path, entry, maxChars)
        }
        return null
      })
    },
  }
}
