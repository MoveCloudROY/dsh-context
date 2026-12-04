import { posix } from 'node:path'
import { commandArgsRecordOf, markersOfText } from '../../shared/commands'
import { asPlainObject, stringOf } from '../../shared/decode'
import { estimateTextTokens } from '../../shared/estimate'
import { isExternalSessionId, parseExternalSessionId, scopeExternalSessionId, type HarnessKind } from '../../shared/external'
import { kindOfCall, parseCallArgs, pathOfArgs } from '../../shared/fileOps'

type DelegationSource = HarnessKind | 'paseo'
type DelegationStatus = 'pending' | 'completed' | 'failed'
type Fields = Record<string, unknown>

export interface DelegationBranch {
  source: DelegationSource
  dispatchSeq: number
  dispatchedAt: number
  status: DelegationStatus
  childId?: string
  callId?: string
  label?: string
  harness?: HarnessKind
  returnSeq?: number
  finishedAt?: number
  durationMs?: number
  briefTokens?: number
  outputTokens?: number
  childTokens?: number
  briefToOutputRatio?: number
  childFilesRead?: number
  repeatedFilesRead?: number
  repeatedExplorationRate?: number
}

export interface ReviewLoopRecord {
  dispatchSeq: number
  reviewSeq: number
  fixSeq: number
  childId?: string
  returnSeq?: number
  recheckSeq?: number
  fixMs?: number
  marginalMs?: number
  marginalTokens?: number
}

export interface ConcurrencySample {
  time: number
  active: number
}

export interface DelegationFinding {
  kind: 'failed' | 'empty-output' | 'high-cost-low-output'
  dispatchSeq: number
  childId?: string
}

export interface DelegationAnalysis {
  branches: DelegationBranch[]
  branchCount: number
  peakConcurrency: number
  concurrency: ConcurrencySample[]
  serialWaitMs: number
  overlapRate: number
  reviewLoops: ReviewLoopRecord[]
  reviewLoopCount: number
  completedReviewLoopCount: number
  findings: DelegationFinding[]
  findingCount: number
}

type ChildObservation = { events: readonly unknown[]; inheritedEventCount?: number }
type ChildInput = readonly unknown[] | ChildObservation

export interface DelegationOptions {
  hostId?: string
  inheritedEventCount?: number
  children?: ReadonlyMap<string, ChildInput> | Readonly<Record<string, ChildInput>>
}

type Point = { seq: number; time: number }
type Event = Point & { type: string; data: Fields }
type Interval = { start: number; end: number }
type Dispatch = Point & { id?: string; label?: string; source: DelegationSource; brief?: number }
type Outcome = Point & { failed: boolean; terminal: boolean; output?: number; tokens?: number }
type Branch = Dispatch & { callId?: string; result?: Outcome; ackAt?: number; synchronous?: true; aliases: string[]; fixes: Fix[] }
type Launch = Dispatch & { callId: string; async: boolean; requestedName?: string; result?: Reply }
type Fix = Point & { target: string; synchronous: boolean; result?: Reply }
type Reply = Point & { text: string; failed: boolean; unmatched?: true }
type ChildRun = { lastTime?: number; result?: Outcome; brief?: number; tokens?: number; output?: number }

const BRANCH_LIMIT = 256
const SAMPLE_LIMIT = 256
const FINDING_LIMIT = 64
const LOOP_LIMIT = 128
const PENDING_LIMIT = 512
const CATALOG_MODES = new Set(['one-shot', 'continuable', 'external', 'unknown'])
const FIX_TEXT = /\b(?:fix|address|resolve|correct|revise|patch|repair|rework|remediate)\b/iu
const REVIEW_TEXT = /\b(?:reviewed|verified|rechecked|review\s+(?:found|passed|failed|complete)|tests?\s+(?:passed|failed))\b/iu
const REVIEW_COMMANDS = [
  /^(?:git\s+(?:diff|show)|pytest|vitest|tsc|cargo\s+test|go\s+test)\b/u,
  /^(?:pnpm|npm|yarn|bun)\s+(?:(?:run|exec)\s+)?(?:test|vitest|lint|typecheck|check)\b/u,
]
const SHELL_TOOLS = new Set(['bash', 'Bash', 'pwsh', 'exec_command'])
const READ_SHELL = /^(cat|head|tail|sed)\s+(.+)$/su
const SHELL_WORDS = /(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\|;&<>])+/gu
const SHELL_CHAIN = new RegExp('#[^\\r\\n]*|' + SHELL_WORDS.source + '|[<>]&|&>|&&|[;&\\r\\n]', 'gu')
const PASEO_VALUE_OPTIONS = new Set([
  '--title', '--provider', '--model', '--thinking', '--mode', '--new-workspace', '--worktree-mode', '--worktree-slug',
  '--new-branch', '--base', '--branch', '--pr-number', '--forge', '--workspace', '--image', '--cwd', '--env', '--label',
  '--wait-timeout', '--output-schema', '--host', '--home', '--format', '-o', '--prompt', '--prompt-file', '--behavior',
])
const XML_ENTITIES = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"]])
const PASEO_TERMINAL = new Set(['completed', 'error', 'errored'])

function integerOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
}

function eventsOf(events: readonly unknown[], start: number, visit: (event: Event) => void): void {
  for (const entry of events) {
    try {
      const row = asPlainObject(entry)
      const seq = integerOf(row?.seq)
      const time = integerOf(row?.time) ?? integerOf(row?.timestamp)
      const type = stringOf(row?.type)
      const data = asPlainObject(row?.data)
      if (seq === undefined || seq < start || time === undefined || type === undefined || data === null) continue
      visit({ seq, time, type, data })
    } catch {
      continue
    }
  }
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    const item = asPlainObject(block)
    if (item?.type === 'text' && typeof item.text === 'string') text += item.text
  }
  return text
}

function textTokens(text: string): number {
  const trimmed = text.trim()
  return trimmed === '' ? 0 : estimateTextTokens(trimmed)
}

function shellOf(name: string, args: Fields | null): string {
  if (!SHELL_TOOLS.has(name)) return ''
  const command = stringOf(args?.command) ?? stringOf(args?.cmd) ?? ''
  return command.replace(/\\\r?\n/gu, ' ').trim().replace(/^cd\s+(?:'[^']*'|"[^"]*"|[^\s;&]+)\s*&&\s*/u, '')
}

function unquote(word: string): string {
  return word.replace(/^(['"])([^]*)\1$/u, '$2').replace(/\\(["'\s\\])/gu, '$1')
}

type PaseoCall = { action: 'run' | 'send'; value: string; text: string; title?: string; async: boolean }

function paseoOf(command: string): PaseoCall | undefined {
  const head = /^(?:command\s+)?(?:[\w./-]+\/)?paseo\s+(run|send)(?:\s+|$)/u.exec(command)
  if (head === null) return
  const tail = command.slice(head[0].length)
  const words = [...tail.matchAll(SHELL_WORDS)]
  const positional: string[] = []
  const options = new Map<string, string>()
  let flags = true
  let cursor = 0
  for (let index = 0; index < words.length; index++) {
    const match = words[index]
    if (/[|;&<>#\r\n]/u.test(tail.slice(cursor, match.index)) || match[0].startsWith('#')) break
    cursor = match.index + match[0].length
    const word = unquote(match[0])
    if (flags && word === '--') {
      flags = false
      continue
    }
    if (flags && match[0].startsWith('-')) {
      const equals = word.indexOf('=')
      const key = equals < 0 ? word : word.slice(0, equals)
      options.set(key, equals < 0 ? '' : unquote(word.slice(equals + 1)))
      const next = words.at(index + 1)
      if (equals < 0 && next !== undefined && PASEO_VALUE_OPTIONS.has(key)
        && /^\s+$/u.test(tail.slice(cursor, next.index))) {
        options.set(key, unquote(next[0]))
        cursor = next.index + next[0].length
        index++
      }
      continue
    }
    positional.push(word)
  }
  const action = head[1] === 'run' ? 'run' : 'send'
  const value = positional[0] ?? ''
  if (value === '') return
  const title = options.get('--title')
  return {
    action,
    value,
    text: action === 'run' ? value : options.get('--prompt') ?? positional.at(1) ?? '',
    async: options.has('--no-wait'),
    ...(title === undefined ? {} : { title: unquote(title) }),
  }
}

function* paseoCallsOf(shell: string): Generator<PaseoCall> {
  if (!shell.includes('paseo')) return
  let start = 0
  for (const { 0: token, index } of shell.matchAll(SHELL_CHAIN)) {
    if (token !== '&&' && token !== ';' && token !== '&' && token !== '\n' && token !== '\r') continue
    const call = paseoOf(shell.slice(start, index).trimStart())
    if (call !== undefined) yield { ...call, async: call.async || token === '&' }
    start = index + token.length
  }
  const call = paseoOf(shell.slice(start).trimStart())
  if (call !== undefined) yield call
}

function readPaths(name: string, args: Fields | null, shell = shellOf(name, args)): string[] {
  const path = name === 'view_file' ? stringOf(args?.AbsolutePath) ?? null
    : kindOfCall(name, args) === 'read' ? pathOfArgs(name, args) : null
  if (path !== null) return [posix.normalize(path.replaceAll('\\', '/'))]
  const command = READ_SHELL.exec(shell)
  if (command === null || /[|;&<>$*`?]/u.test(command[2])) return []
  const words = [...command[2].matchAll(SHELL_WORDS)].map(match => unquote(match[0]))
  if (command[1] === 'sed') {
    if (words[0] !== '-n' || !/^\d+(?:,\d+)?p$/u.test(words[1] ?? '')) return []
    words.splice(0, 2)
  } else if (command[1] !== 'cat' && /^-[nc]$/u.test(words[0] ?? '')) words.splice(0, 2)
  return words.filter(word => word !== '' && !word.startsWith('-')).map(word => posix.normalize(word))
}

function timeIndex(rows: readonly { time: number }[], time: number): number {
  let lo = 0
  let hi = rows.length
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2)
    if (rows[mid].time < time) lo = mid + 1
    else hi = mid
  }
  return lo
}

function knownId(source: DelegationSource, raw: string, hostId: string | undefined): string {
  if (source === 'dsh') return raw
  const id = isExternalSessionId(raw) ? raw : `ext:${source}:${raw}`
  if (!isExternalSessionId(id)) return raw
  return hostId === undefined ? id : scopeExternalSessionId(id, hostId)
}

type Catalog = Dispatch & { id: string }

function catalogOf(event: Event): Catalog | undefined {
  const { data, seq } = event
  const id = stringOf(data.childId)
  const createdAt = integerOf(data.childCreatedAt)
  const mode = stringOf(data.mode)
  const label = stringOf(data.label)
  if (id === undefined || createdAt === undefined || mode === undefined || !CATALOG_MODES.has(mode)) return
  if (mode === 'continuable' && label === undefined) return
  const dispatchedAt = integerOf(data.dispatchedAt)
  const name = stringOf(data.name) ?? label
  const source = mode === 'external' && dispatchedAt !== undefined ? 'paseo' : parseExternalSessionId(id)?.source ?? 'dsh'
  return {
    id: source === 'paseo' ? unquote(id) : id,
    seq,
    time: dispatchedAt ?? createdAt,
    source,
    ...(name === undefined ? {} : { label: source === 'paseo' ? unquote(name) : name }),
  }
}

function launchOf(point: Point, callId: string, name: string, args: Fields | null, paseo: PaseoCall | undefined): Launch | undefined {
  let source: DelegationSource
  let prompt = ''
  let async = args?.run_in_background === true
  let label = stringOf(args?.description)
  if (paseo?.action === 'run') {
    source = 'paseo'
    prompt = paseo.text
    label = paseo.title
    async = paseo.async
  } else if (name === 'Agent' || (name === 'Task' && stringOf(args?.prompt) !== undefined)) {
    source = 'claude'
    prompt = stringOf(args?.prompt) ?? ''
  } else if (name === 'invoke_subagent' || name === 'swarm') {
    source = 'antigravity'
    prompt = stringOf(args?.Prompt) ?? stringOf(args?.Task) ?? stringOf(args?.prompt) ?? ''
    label ??= stringOf(args?.Role)
    async = true
  } else if (/^subagent(?:_\w+)?$/u.test(name)) {
    source = 'dsh'
    prompt = stringOf(args?.prompt) ?? ''
  } else return
  const requestedName = stringOf(args?.name)
  return {
    ...point,
    callId,
    source,
    async,
    ...(label === undefined ? {} : { label }),
    ...(requestedName === undefined ? {} : { requestedName }),
    ...(prompt.trim() === '' ? {} : { brief: textTokens(prompt) }),
  }
}

function fixOf(point: Point, name: string, args: Fields | null, paseo: PaseoCall | undefined, hostId: string | undefined): Fix | undefined {
  const native = name === 'send_message' || name === 'SendMessage'
  const target = paseo?.action === 'send' ? knownId('paseo', paseo.value, hostId)
    : native ? stringOf(args?.agent) ?? stringOf(args?.agent_id) ?? stringOf(args?.recipient) : undefined
  const text = paseo?.action === 'send' ? paseo.text : stringOf(args?.message) ?? stringOf(args?.content) ?? ''
  if (target === undefined || !FIX_TEXT.test(text)) return
  return { ...point, target, synchronous: paseo?.async === false }
}

function isFailure(text: string, error: boolean): boolean {
  const markers = markersOfText(text)
  return error || (markers.exit ?? 0) !== 0 || markers.signal !== undefined
    || markers.timedOut === true || markers.stopped === true || markers.denied === true
}

function returnedOf(event: Event, hostId: string | undefined): { id: string; result: Outcome } | undefined {
  const message = asPlainObject(event.data.message) ?? event.data
  const source = asPlainObject(message.source)
  const text = textOf(message.content)
  let id = stringOf(source?.senderSessionId) ?? stringOf(source?.senderId)
  let failed = false
  let terminal = false
  let output: number | undefined
  if (source?.kind === 'subagent-settled') {
    const reason = stringOf(source.stopReason)
    const summary = stringOf(source.summary) ?? ''
    failed = reason === undefined ? /\b(?:failed|declined|was stopped|ran out of room|ended abnormally)\b/u.test(summary) : reason !== 'completed'
    terminal = true
    const report = text.replace(summary, '').replace(/^\s*Its closing message:/u, '').trim()
    if (report.startsWith('It sent you a message just before finishing')) {
      const structured = report.indexOf('Structured result: ')
      if (structured >= 0) output = textTokens(report.slice(structured + 'Structured result: '.length))
    } else if (report.startsWith('It left no closing message.')) {
      const structured = report.indexOf('Structured result: ')
      output = structured < 0 ? 0 : textTokens(report.slice(structured + 'Structured result: '.length))
    } else output = textTokens(report)
  } else if (source?.kind === 'agent-message' || source?.kind === 'team-message') {
    output = textTokens(text.replace(/^(?:Agent [^\n]+ sent a message:|Team message (?:\S+ )?from [^:\n]+:)\s*/u, ''))
  } else {
    const paseo = /^\s*<paseo-system\b([^>]+)>\s*([^]*?)\s*<\/paseo-system>\s*$/u.exec(text)
    const claude = /^\s*<task-notification>([^]*)<\/task-notification>\s*$/u.exec(text)
    if (paseo !== null) {
      const sender = /\bsource-agent-id="([^"]+)"/u.exec(paseo[1])?.[1]
      if (sender === undefined) return
      id = knownId('paseo', sender, hostId)
      const kind = /\bkind="([^"]+)"/u.exec(paseo[1])?.[1]
      if (kind === 'agent-message') {
        output = textTokens(paseo[2].replace(/&(amp|lt|gt|quot|apos);/gu, (entity, key: string) => XML_ENTITIES.get(key) as string))
      } else {
        const event = /\bevent="(finished|errored|closed)"/u.exec(paseo[1])?.[1]
        if (kind !== 'agent-notification' || event === undefined) return
        terminal = true
        failed = event !== 'finished'
      }
    } else if (claude !== null) {
      const taskId = /<task-id>([^<]+)<\/task-id>/u.exec(claude[1])?.[1]
      const status = /<status>(completed|failed|stopped)<\/status>/u.exec(claude[1])?.[1]
      if (taskId === undefined || status === undefined) return
      id = knownId('claude', taskId, hostId)
      terminal = true
      failed = status !== 'completed'
      output = textTokens(/<result>([^]*?)<\/result>/u.exec(claude[1])?.[1] ?? '')
    } else return
  }
  if (id === undefined) return
  return { id, result: { seq: event.seq, time: event.time, failed, terminal, ...(output === undefined ? {} : { output }) } }
}

type Tool = { point: Point; paths: string[]; wait: boolean; review: boolean; transport?: true }

function remember<T>(pending: Map<string, T>, id: string, value: T): void {
  pending.set(id, value)
  if (pending.size > PENDING_LIMIT) pending.delete(pending.keys().next().value as string)
}

function collect(events: readonly unknown[], inherited: number, hostId: string | undefined) {
  const dispatches = new Map<string, (Launch | Fix)[]>()
  const launches: Launch[] = []
  const fixes: Fix[] = []
  const catalogs = new Map<string, Catalog>()
  const returns = new Map<string, Outcome[]>()
  const jobs = new Map<string, Outcome>()
  const reads = new Map<string, Point>()
  const waits: Interval[] = []
  const work: Interval[] = []
  const reviews: Point[] = []
  const pending = new Map<string, Tool>()
  const taskOwners = new Map<string, string>()

  function addReturn(id: string, result: Outcome): void {
    const prior = returns.get(id)
    if (prior === undefined) returns.set(id, [result])
    else prior.push(result)
  }

  function toolOf(point: Point, id: string, name: string, data: Fields): Tool {
    const args = commandArgsRecordOf(data.arguments)
    const shell = shellOf(name, args)
    if (point.seq >= inherited && !dispatches.has(id)) {
      const calls = [...paseoCallsOf(shell)]
      const actions: (Launch | Fix)[] = []
      for (const paseo of calls.length === 0 ? [undefined] : calls) {
        const action = launchOf(point, id, name, args, paseo) ?? fixOf(point, name, args, paseo, hostId)
        if (action === undefined) continue
        actions.push(action)
        if ('source' in action) launches.push(action)
        else fixes.push(action)
      }
      if (actions.length > 0) dispatches.set(id, actions)
    }
    return {
      point,
      paths: readPaths(name, args, shell),
      wait: name === 'wait_agent' || (name === 'TaskOutput' && args?.block !== false),
      review: name === 'review' || REVIEW_COMMANDS.some(pattern => pattern.test(shell)),
    }
  }

  function markTransport(data: Fields): void {
    const root = pending.get(stringOf(data.rootCallId) ?? '')
    if (root !== undefined) root.transport = true
  }

  eventsOf(events, 0, (event) => {
    const { type, data, seq, time } = event
    const own = seq >= inherited
    const point = { seq, time }
    if (type === 'tool/call' || type === 'tool/ptc-dispatch-start') {
      const id = stringOf(data.callId) ?? stringOf(data.subCallId)
      const name = stringOf(data.name)
      if (id === undefined || name === undefined || pending.has(id)) return
      if (type === 'tool/ptc-dispatch-start') markTransport(data)
      remember(pending, id, toolOf(point, id, name, data))
      return
    }
    if (type === 'tool/result' || type === 'tool/ptc-dispatch') {
      const message = asPlainObject(data.message)
      const id = stringOf(message?.toolCallId) ?? stringOf(asPlainObject(message?.source)?.callId) ?? stringOf(data.subCallId)
      if (id === undefined) return
      if (type === 'tool/ptc-dispatch') markTransport(data)
      const name = type === 'tool/ptc-dispatch' ? stringOf(data.name) : undefined
      const call = pending.get(id) ?? (name === undefined ? undefined : toolOf(point, id, name, data))
      const actions = dispatches.get(id)
      const started = call?.point ?? actions?.[0]
      if (started === undefined) return
      const text = textOf(message?.content ?? data.content)
      const failed = isFailure(text, message?.isError === true || (type === 'tool/ptc-dispatch' && data.isError === true))
      pending.delete(id)
      if (!failed && call !== undefined) for (const path of call.paths) if (!reads.has(path)) reads.set(path, point)
      if (!own || started.seq < inherited) return
      if (actions !== undefined) recordReplies(actions, { ...point, text, failed }, hostId)
      if (call === undefined) return
      if (call.review) reviews.push(point)
      const window = { start: call.point.time, end: time }
      if (call.wait && !failed) waits.push(window)
      else if (actions === undefined && call.transport !== true) work.push(window)
      return
    }
    if (!own) return
    if (type === 'subagent/catalog') {
      const catalog = catalogOf(event)
      if (catalog !== undefined) {
        const brief = catalogs.get(catalog.id)?.brief
        catalogs.set(catalog.id, { ...(brief === undefined ? {} : { brief }), ...catalog })
      }
    } else if (type === 'team/member') {
      const member = asPlainObject(data.member)
      const id = stringOf(member?.id)
      if (id === undefined || id === data.teamId) return
      const label = stringOf(member?.name)
      if ((member?.phase === 'active' || member?.phase === 'failed') && !catalogs.has(id)) {
        catalogs.set(id, { ...point, id, source: 'dsh', ...(label === undefined ? {} : { label }) })
      }
      if (member?.phase === 'failed') addReturn(id, { ...point, failed: true, terminal: true })
    } else if (type === 'team/task') {
      const task = asPlainObject(data.task)
      const id = stringOf(task?.id)
      if (id === undefined) return
      const owner = stringOf(task?.ownerId) ?? taskOwners.get(id)
      if (owner === undefined || owner === data.teamId) return
      if (task?.status === 'in_progress') {
        taskOwners.set(id, owner)
        const brief = textTokens(stringOf(task.description) ?? '')
        const label = stringOf(task.ownerName)
        const existing = catalogs.get(owner)
        if (existing === undefined) catalogs.set(owner, { ...point, id: owner, source: 'dsh', brief, ...(label === undefined ? {} : { label }) })
        else existing.brief ??= brief
      } else if (task?.status === 'completed' && taskOwners.delete(id)) {
        addReturn(owner, { ...point, failed: false, terminal: true })
      }
    } else if (type === 'team/message/queued') {
      const message = asPlainObject(data.message)
      const sender = stringOf(message?.senderId)
      const target = stringOf(message?.targetId)
      if (sender === undefined || target === undefined) return
      const text = textOf(message?.content)
      if (target === data.teamId) addReturn(sender, { ...point, failed: false, terminal: false, output: textTokens(text) })
      if (sender === data.teamId && FIX_TEXT.test(text)) fixes.push({ ...point, target, synchronous: false })
    } else if (type === 'user/message' || type === 'developer/message') {
      const returned = returnedOf(event, hostId)
      if (returned !== undefined) addReturn(returned.id, returned.result)
    } else if (type === 'assistant/message' && REVIEW_TEXT.test(textOf(asPlainObject(data.message)?.content))) {
      reviews.push(point)
    } else if (type === 'job/settled' && data.kind === 'subagent') {
      const id = stringOf(asPlainObject(data.toolCall)?.callId) ?? stringOf(data.jobId)
      if (id !== undefined) jobs.set(id, { seq, time: integerOf(data.finishedAt) ?? time, failed: data.status !== 'completed', terminal: true })
    }
  })
  return { launches, fixes, catalogs, returns, jobs, reads, waits, work, reviews }
}

type Parent = ReturnType<typeof collect> & { intervals: Interval[] }

function paseoText(raw: string): string {
  return raw.trim().replace(/^Chunk ID:[^]*?\n(?:Final output|Output):\s*/u, '')
    .replace(/^(?:(?:Created|Completed) At: [^\r\n]+\r?\n)+/u, '')
    .replace(/^Command exited with code \d+\.\s+Command output:\s*/u, '')
    .replace(/\[exit code: \d+\]\s*$/u, '').trim()
}

function paseoResult(raw: string): Fields | null {
  const text = paseoText(raw)
  const row = /^(\S+)[ \t]{2,}(created|running|completed|permission|timeout|error)(?=[ \t]|$)/mu.exec(text)
  return parseCallArgs(text) ?? (row === null ? null : { agentId: row[1], status: row[2] })
}

function recordReplies(actions: readonly (Launch | Fix)[], reply: Reply, hostId: string | undefined): void {
  if (actions.length === 1) {
    actions[0].result = reply
    return
  }
  const responses = [...paseoText(reply.text).matchAll(/^\{(?:[^\r\n]*\}|\r?\n[^]*?^\})[ \t]*\r?$/gmu)].flatMap(([text]) => {
    const data = paseoResult(text)
    const id = stringOf(data?.agentId)
    return id === undefined ? [] : [{ text, id: knownId('paseo', unquote(id), hostId), title: unquote(stringOf(data?.title) ?? '') }]
  })
  for (const action of actions) {
    const matches = responses.filter(({ id, title }) => 'source' in action ? title === action.label : id === action.target)
    action.result = matches.length === 1 ? { ...reply, text: matches[0].text, failed: false }
      : { ...reply, text: '', failed: false, unmatched: true }
  }
}

function identitiesOf(launch: Launch, text: string, hostId: string | undefined): string[] {
  if (launch.source === 'antigravity') {
    const record = parseCallArgs(text.replace(/^Created At:[^\n]*\nCompleted At:[^\n]*\n\s*/u, '')
      .replace(/^Created the following subagent:\s*(\{[^]*?^\})[^]*$/mu, '$1').trim())
    const list: unknown[] = Array.isArray(record?.agents) ? record.agents : [record]
    return [...new Set(list.flatMap((row) => {
      const nativeId = stringOf(asPlainObject(row)?.conversationId)
      if (nativeId === undefined) return []
      const id = knownId('antigravity', nativeId, hostId)
      return isExternalSessionId(id) ? [id] : []
    }))]
  }
  const paseo = launch.source === 'paseo' ? paseoResult(text) : null
  const id = launch.source === 'claude' ? /^\s*agentId:\s*([\w.-]+)\b/mu.exec(text)?.[1]
    : launch.source === 'paseo' ? stringOf(paseo?.agentId)
      ?? /^\s*(?:Agent ID:\s*|Created agent\s+)([\w.-]+)\b/mu.exec(text)?.[1]
      : /^started subagent\s+(\S+)\s*$/u.exec(text.trim())?.[1]
  return id === undefined ? [] : [knownId(launch.source, launch.source === 'paseo' ? unquote(id) : id, hostId)]
}

function launchOutcome(launch: Launch): Outcome | undefined {
  const result = launch.result
  if (result === undefined || result.unmatched === true) return
  const text = result.text.trim()
  if (result.failed) return { seq: result.seq, time: result.time, failed: true, terminal: true }
  if (launch.async || /^started (?:background )?subagent\b/u.test(text) || /^Async agent launched\b/u.test(text)
    || markersOfText(text).backgroundAck === true) return
  if (launch.source === 'paseo') {
    const payload = paseoResult(text)
    const status = stringOf(payload?.agentId) === undefined ? undefined : stringOf(payload?.status)
    if (status !== undefined && !PASEO_TERMINAL.has(status)) return
    if (status !== undefined) return { seq: result.seq, time: result.time, failed: status !== 'completed', terminal: true }
  }
  const tokens = integerOf(Number(/<usage>[^]*?total_tokens:\s*(\d+)/iu.exec(text)?.[1]))
  const output = textTokens(text.replace(/^\s*agentId:[^\n]*(?:\n|$)/gmu, '').replace(/<usage>[^]*?<\/usage>/giu, ''))
  return { seq: result.seq, time: result.time, failed: false, terminal: true, output, ...(tokens === undefined ? {} : { tokens }) }
}

type CatalogGroup = [Catalog[], Map<number, number>]

function catalogGroups(catalogs: Iterable<Catalog>): Map<string, CatalogGroup> {
  const groups = new Map<string, CatalogGroup>()
  for (const catalog of catalogs) {
    const { source, label } = catalog
    for (const key of label === undefined ? [source] : [source, `${source}:${label}`]) {
      const group: CatalogGroup = groups.get(key) ?? [[], new Map()]
      group[0].push(catalog)
      groups.set(key, group)
    }
  }
  for (const [rows] of groups.values()) rows.sort((a, b) => a.time - b.time)
  return groups
}

function nextCatalog([rows, skips]: CatalogGroup, start: number, claimed: ReadonlySet<string>): number {
  let next = start
  while (next < rows.length && claimed.has(rows[next].id)) next = skips.get(next) ?? next + 1
  for (let i = start; i < next;) {
    const following = skips.get(i) ?? i + 1
    skips.set(i, next)
    i = following
  }
  return next
}

function nextPaseoLaunches(launches: readonly Launch[]): Map<Launch, number> {
  const next = new Map<Launch, number>()
  const last = new Map<string, Launch>()
  for (const launch of launches) {
    if (launch.source !== 'paseo' || launch.label === undefined) continue
    const previous = last.get(launch.label)
    if (previous !== undefined) next.set(previous, launch.time)
    last.set(launch.label, launch)
  }
  return next
}

function branchesOf(parent: Parent, hostId: string | undefined): Branch[] {
  const { catalogs, launches } = parent
  const branches: Branch[] = []
  const claimed = new Set<string>()
  const groups = catalogGroups(catalogs.values())
  const nextLaunches = nextPaseoLaunches(launches)
  for (const launch of launches) {
    const text = launch.result?.text ?? ''
    const ids = launch.result?.failed === true ? [] : identitiesOf(launch, text, hostId)
    const result = launchOutcome(launch)
    const backgroundJob = /^started background subagent job (\S+)\s*$/u.exec(text)?.[1]
    const job = parent.jobs.get(launch.callId) ?? (backgroundJob === undefined ? undefined : parent.jobs.get(backgroundJob))
    const outcome = result ?? job
    const end = launch.result?.time
    const namedPaseo = launch.source === 'paseo' && launch.label !== undefined
    const replyTime = end ?? -Infinity
    const list: (string | undefined)[] = ids.length === 0 ? [undefined] : ids
    for (const alias of list) {
      const direct = alias === undefined ? undefined : catalogs.get(alias)
      let match = direct
      if (match === undefined && (namedPaseo || end !== undefined)
        && (launch.result?.failed !== true || launch.requestedName !== undefined)) {
        const name = launch.requestedName ?? (launch.source === 'dsh' ? alias : launch.label)
        const group = groups.get(name === undefined ? launch.source : `${launch.source}:${name}`)
        if (group !== undefined) {
          const [rows] = group
          const index = nextCatalog(group, timeIndex(rows, launch.time), claimed)
          const first = rows.at(index)
          if (first !== undefined) {
            const limit = namedPaseo && first.time > replyTime ? (nextLaunches.get(launch) ?? Infinity) - 1 : replyTime
            const second = rows.at(nextCatalog(group, index + 1, claimed))
            if (first.time <= limit && (second === undefined || second.time > limit)) match = first
          }
        }
      }
      const id = match?.id ?? (launch.source === 'dsh' ? undefined : alias)
      if (id !== undefined && (match !== undefined || launch.source === 'paseo')) {
        if (claimed.has(id)) continue
        claimed.add(id)
      }
      const label = launch.label ?? match?.label
      const brief = launch.brief ?? match?.brief
      const synchronous = !launch.async && outcome === result && result !== undefined && (!result.failed || match !== undefined)
      const aliases = [alias, launch.requestedName, match?.label].filter(value => value !== undefined)
      branches.push({
        seq: launch.seq,
        time: launch.time,
        source: launch.source,
        callId: launch.callId,
        aliases,
        fixes: [],
        ...(id === undefined ? {} : { id }),
        ...(label === undefined ? {} : { label }),
        ...(brief === undefined ? {} : { brief }),
        ...(outcome === undefined ? {} : { result: outcome }),
        ...(end === undefined || launch.result?.failed === true ? {} : { ackAt: end }),
        ...(synchronous ? { synchronous: true } : {}),
      })
    }
  }
  for (const [id, catalog] of catalogs) {
    if (!claimed.has(id)) branches.push({ ...catalog, aliases: [], fixes: [] })
  }
  return branches.sort((a, b) => a.seq - b.seq)
}

function aliasesOf(branches: readonly Branch[]): Map<string, Branch | null> {
  const aliases = new Map<string, Branch | null>()
  for (const branch of branches) {
    const native = parseExternalSessionId(branch.id)?.nativeId
    for (const alias of [branch.id, native, branch.label, ...branch.aliases]) {
      if (alias === undefined) continue
      const prior = aliases.get(alias)
      aliases.set(alias, prior === undefined || prior === branch ? branch : null)
    }
  }
  return aliases
}

function childOf(children: DelegationOptions['children'], id: string | undefined): ChildObservation | undefined {
  if (children === undefined || id === undefined) return
  const input = 'get' in children && typeof children.get === 'function' ? children.get(id)
    : Object.hasOwn(children, id) ? (children as Readonly<Record<string, ChildInput>>)[id] : undefined
  if (input === undefined) return
  if (Array.isArray(input)) return { events: input }
  return input as ChildObservation
}

function usageOf(value: unknown): number | undefined {
  const usage = asPlainObject(value)
  const total = integerOf(usage?.totalTokens)
  if (total !== undefined && total >= 0) return total
  let sum: number | undefined
  for (const key of ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens']) {
    const count = integerOf(usage?.[key])
    if (count !== undefined && count >= 0) sum = (sum ?? 0) + count
  }
  return sum
}

function inspectChild(child: ChildObservation, starts: readonly Point[], parentReads: ReadonlyMap<string, Point>) {
  const runs: ChildRun[] = starts.map(() => ({}))
  const pending = new Map<string, string[]>()
  const files = new Set<string>()
  let repeated = 0
  eventsOf(child.events, child.inheritedEventCount ?? 0, (event) => {
    const { type, data, seq, time } = event
    if (time < starts[0].time) return
    const index = timeIndex(starts, time + 1) - 1
    const run = runs[index]
    if (type === 'tool/call' || type === 'tool/ptc-dispatch-start') {
      const id = stringOf(data.callId) ?? stringOf(data.subCallId)
      const name = stringOf(data.name)
      if (id === undefined || name === undefined) return
      const paths = readPaths(name, commandArgsRecordOf(data.arguments))
      if (paths.length > 0) remember(pending, id, paths)
    } else if (type === 'tool/result' || type === 'tool/ptc-dispatch') {
      const message = asPlainObject(data.message)
      const id = stringOf(message?.toolCallId) ?? stringOf(asPlainObject(message?.source)?.callId) ?? stringOf(data.subCallId)
      if (id === undefined) return
      const name = type === 'tool/ptc-dispatch' ? stringOf(data.name) : undefined
      const paths = pending.get(id) ?? (name === undefined ? undefined : readPaths(name, commandArgsRecordOf(data.arguments)))
      if (paths === undefined) return
      pending.delete(id)
      const failed = message?.isError === true || (type === 'tool/ptc-dispatch' && data.isError === true)
      if (isFailure(textOf(message?.content ?? data.content), failed)) return
      for (const path of paths) {
        if (files.has(path)) continue
        files.add(path)
        const previous = parentReads.get(path)
        if (previous !== undefined && previous.seq < starts[0].seq && previous.time <= starts[0].time) repeated++
      }
    }
    if (run.result !== undefined) return
    run.lastTime = Math.max(run.lastTime ?? time, time)
    if (type === 'assistant/message') {
      const message = asPlainObject(data.message)
      if (message !== null && Array.isArray(message.content) && message.content.length > 0) {
        run.output = textTokens(textOf(message.content))
      }
      const usage = usageOf(data.usage)
      if (usage !== undefined) run.tokens = (run.tokens ?? 0) + usage
    } else if (type === 'user/message') {
      const message = asPlainObject(data.message) ?? data
      const source = asPlainObject(message.source)
      if (run.brief === undefined && (source === null || source.kind === 'user')) {
        const brief = textTokens(textOf(message.content).replace(/Your final answer is delivered automatically[^]*$/u, ''))
        if (brief > 0) run.brief = brief
      }
    } else if (type === 'turn/end') {
      const reason = stringOf(asPlainObject(data.reason)?.kind)
      if (reason === undefined || reason === 'forked') return
      run.result = { seq, time, failed: reason !== 'completed', terminal: true, output: run.output ?? 0 }
    }
  })
  return { runs, fileCount: files.size, repeated }
}

function combine(current: Outcome | undefined, next: Outcome): Outcome {
  return current === undefined || (!current.terminal && next.terminal) ? { ...current, ...next } : current
}

function reviewOf(reviews: readonly Point[], delivery: Outcome | undefined, before: Point | undefined): Point | undefined {
  if (delivery === undefined || delivery.failed) return
  for (let i = timeIndex(reviews, delivery.time); i < reviews.length; i++) {
    const review = reviews[i]
    if (before !== undefined && review.time > before.time) return
    if (review.seq > delivery.seq && (before === undefined || review.seq < before.seq)) return review
  }
}

function analyzeBranch(
  branch: Branch, parent: Parent, options: DelegationOptions, deliver: readonly Outcome[], addLoop: (loop: ReviewLoopRecord) => void,
): DelegationBranch {
  const child = childOf(options.children, branch.id)
  const starts = [branch, ...branch.fixes]
  const observed = child === undefined ? undefined : inspectChild(child, starts, parent.reads)
  const firstRun = observed?.runs[0]
  let result: Outcome | undefined
  let delivered: Outcome | undefined
  let cursor = 0

  for (const [index, start] of starts.entries()) {
    const following = starts.at(index + 1)
    const run = observed?.runs[index]
    const fix = index === 0 ? undefined : branch.fixes[index - 1]
    const feedback = fix?.result
    let delivery = index === 0 ? branch.result : undefined
    let end = index === 0 ? branch.ackAt : feedback?.time
    if (fix?.synchronous && feedback !== undefined && !markersOfText(feedback.text).backgroundAck) {
      const status = stringOf(paseoResult(feedback.text)?.status)
      if (status !== undefined && PASEO_TERMINAL.has(status)) {
        delivery = { seq: feedback.seq, time: feedback.time, failed: status !== 'completed', terminal: true }
        parent.waits.push({ start: start.time, end: feedback.time })
      }
    }
    for (; cursor < deliver.length; cursor++) {
      const next = deliver[cursor]
      if (following !== undefined && next.time >= following.time && next.seq >= following.seq) break
      if (next.time < start.time) continue
      delivery = combine(delivery, next)
      end = Math.max(end ?? next.time, next.time)
    }
    const finish = delivery?.terminal === true ? delivery : run?.result
    end = finish?.time ?? Math.max(end ?? start.time, run?.lastTime ?? start.time)
    if (following !== undefined) end = Math.min(end, following.time)
    if (end > start.time && (branch.result?.failed !== true || branch.id !== undefined)) {
      parent.intervals.push({ start: start.time, end })
    }
    if (index === 0) {
      result = finish ?? delivery
    } else {
      const review = reviewOf(parent.reviews, delivered, start)
      if (review !== undefined) {
        const recheck = reviewOf(parent.reviews, delivery, following)
        addLoop({
          dispatchSeq: branch.seq,
          reviewSeq: review.seq,
          fixSeq: start.seq,
          ...(branch.id === undefined ? {} : { childId: branch.id }),
          ...(delivery === undefined ? {} : { returnSeq: delivery.seq }),
          ...(finish === undefined ? {} : { fixMs: Math.max(0, end - start.time) }),
          ...(recheck === undefined ? {} : { recheckSeq: recheck.seq, marginalMs: Math.max(0, recheck.time - start.time) }),
          ...(run?.tokens === undefined ? {} : { marginalTokens: run.tokens }),
        })
      }
    }
    delivered = delivery
  }
  if (branch.synchronous === true && branch.result !== undefined) parent.waits.push({ start: branch.time, end: branch.result.time })
  const status = result?.terminal === true ? (result.failed ? 'failed' : 'completed') : 'pending'
  const output = result?.output ?? firstRun?.output
  const tokens = firstRun?.tokens ?? result?.tokens
  const brief = branch.brief ?? firstRun?.brief
  const kind = parseExternalSessionId(branch.id)?.source
  const harness = kind === 'paseo' ? undefined : kind ?? (branch.source === 'paseo' ? (branch.id === undefined ? undefined : 'dsh') : branch.source)
  return {
    source: branch.source,
    dispatchSeq: branch.seq,
    dispatchedAt: branch.time,
    status,
    ...(branch.id === undefined ? {} : { childId: branch.id }),
    ...(branch.callId === undefined ? {} : { callId: branch.callId }),
    ...(branch.label === undefined ? {} : { label: branch.label.slice(0, 160) }),
    ...(harness === undefined ? {} : { harness }),
    ...(result === undefined || result === firstRun?.result ? {} : { returnSeq: result.seq }),
    ...(result === undefined || !result.terminal ? {} : { finishedAt: result.time, durationMs: Math.max(0, result.time - branch.time) }),
    ...(output === undefined ? {} : { outputTokens: output }),
    ...(brief === undefined ? {} : { briefTokens: brief }),
    ...(tokens === undefined ? {} : { childTokens: tokens }),
    ...(brief === undefined || output === undefined || output === 0 ? {} : { briefToOutputRatio: brief / output }),
    ...(observed === undefined ? {} : {
      childFilesRead: observed.fileCount,
      repeatedFilesRead: observed.repeated,
      ...(observed.fileCount === 0 ? {} : { repeatedExplorationRate: observed.repeated / observed.fileCount }),
    }),
  }
}

function concurrencyOf(active: readonly Interval[], waits: readonly Interval[], work: readonly Interval[]) {
  const points = new Map<number, [number, number, number]>()
  for (const [kind, intervals] of [active, waits, work].entries()) {
    for (const { start, end } of intervals) {
      if (end <= start) continue
      for (const [time, delta] of [[start, 1], [end, -1]]) {
        const changes = points.get(time) ?? [0, 0, 0]
        changes[kind] += delta
        points.set(time, changes)
      }
    }
  }
  const times = [...points].sort(([a], [b]) => a - b)
  const changeCount = times.reduce((count, [, changes]) => count + Number(changes[0] !== 0), 0)
  const stride = Math.ceil(changeCount / (SAMPLE_LIMIT - 1))
  const concurrency: ConcurrencySample[] = []
  let sample: ConcurrencySample | undefined
  let peakConcurrency = 0
  let serialWaitMs = 0
  let overlapping = 0
  let busy = 0
  const sums = [0, 0, 0]
  let lastTime = 0
  let lastChange = 0
  let index = 0
  for (const [time, changes] of times) {
    const delta = time - lastTime
    if (sums[0] > 0) busy += delta
    if (sums[0] > 1) overlapping += delta
    if (sums[0] === 1 && sums[1] > 0 && sums[2] === 0) serialWaitMs += delta
    for (let kind = 0; kind < sums.length; kind++) sums[kind] += changes[kind]
    peakConcurrency = Math.max(peakConcurrency, sums[0])
    lastTime = time
    if (changes[0] === 0) continue
    if (sample === undefined || sums[0] > sample.active) sample = { time, active: sums[0] }
    lastChange = time
    if (++index % stride === 0) {
      concurrency.push(sample)
      sample = undefined
    }
  }
  if (sample !== undefined) concurrency.push(sample)
  if (concurrency.at(-1)?.time !== lastChange) concurrency.push({ time: lastChange, active: 0 })
  return { peakConcurrency, concurrency, serialWaitMs, overlapRate: overlapping / busy }
}

function findingOf(branch: DelegationBranch): DelegationFinding | undefined {
  let kind: DelegationFinding['kind']
  if (branch.status === 'failed') kind = 'failed'
  else if (branch.status === 'completed' && branch.outputTokens === 0) kind = 'empty-output'
  else if (branch.status === 'completed' && branch.outputTokens !== undefined
    && ((branch.childTokens ?? 0) >= Math.max(1_000, branch.outputTokens * 20)
      || (Number(branch.durationMs) >= 120_000 && branch.outputTokens <= 32))) kind = 'high-cost-low-output'
  else return
  return { kind, dispatchSeq: branch.dispatchSeq, ...(branch.childId === undefined ? {} : { childId: branch.childId }) }
}

export function analyzeDelegation(events: readonly unknown[], options: DelegationOptions = {}): DelegationAnalysis {
  const { hostId } = options
  const parent: Parent = { ...collect(events, options.inheritedEventCount ?? 0, hostId), intervals: [] }
  const branches = branchesOf(parent, hostId)
  const aliases = aliasesOf(branches)
  const outcomes = new Map<Branch, Outcome[]>()
  for (const [id, list] of parent.returns) {
    const branch = aliases.get(id)
    if (branch == null) continue
    const previous = outcomes.get(branch)
    if (previous === undefined) outcomes.set(branch, list)
    else for (const outcome of list) previous.push(outcome)
  }

  for (const fix of parent.fixes) {
    const resolved = fix.synchronous ? stringOf(paseoResult(fix.result?.text ?? '')?.agentId) : undefined
    const branch = aliases.get(resolved === undefined ? fix.target : knownId('paseo', unquote(resolved), hostId))
    if (branch == null || fix.time < branch.time || fix.result?.failed === true) continue
    branch.fixes.push(fix)
  }
  parent.reviews.sort((a, b) => a.time - b.time || a.seq - b.seq)
  const analysis: DelegationAnalysis = {
    branches: [],
    branchCount: branches.length,
    concurrency: [],
    peakConcurrency: 0,
    serialWaitMs: 0,
    overlapRate: 0,
    reviewLoops: [],
    reviewLoopCount: 0,
    completedReviewLoopCount: 0,
    findings: [],
    findingCount: 0,
  }
  for (const branch of branches) {
    const deliveries = outcomes.get(branch) ?? []
    deliveries.sort((a, b) => a.time - b.time || a.seq - b.seq)
    branch.fixes.sort((a, b) => a.time - b.time || a.seq - b.seq)
    const row = analyzeBranch(branch, parent, options, deliveries, (loop) => {
      analysis.reviewLoopCount++
      if (loop.recheckSeq !== undefined) analysis.completedReviewLoopCount++
      if (analysis.reviewLoops.length < LOOP_LIMIT) analysis.reviewLoops.push(loop)
    })
    if (analysis.branches.length < BRANCH_LIMIT) analysis.branches.push(row)
    const finding = findingOf(row)
    if (finding !== undefined) {
      analysis.findingCount++
      if (analysis.findings.length < FINDING_LIMIT) analysis.findings.push(finding)
    }
  }
  if (parent.intervals.length > 0) Object.assign(analysis, concurrencyOf(parent.intervals, parent.waits, parent.work))
  return analysis
}
