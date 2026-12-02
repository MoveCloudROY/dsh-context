import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { commandTool, markersOfText } from '../../shared/commands'
import { asPlainObject, stringOf } from '../../shared/decode'
import { estimateTextTokens } from '../../shared/estimate'
import type { CotFidelity } from '../../shared/external'
import { kindOfCall, parseCallArgs, pathOfArgs } from '../../shared/fileOps'
import { resultTextsOf } from '../foldCommands'
import { tokenCountOf } from '../foldMetering'

interface CotPosition {
  seq: number
  turn?: number
  step?: number
}

export interface CotFinding extends CotPosition {
  kind: 'overthinking' | 'underthinking' | 'repetition' | 'backtracking' | 'tool-error-loop' | 'plan-drift'
    | 'unrecovered-error' | 'post-compaction-reread' | 'post-compaction-error'
}

export interface CotStepSummary extends CotPosition {
  reasoningTokens: number
  answerTokens: number
  toolCalls: number
  withinStepRepeatRate: number | null
  adjacentStepRepeatRate: number | null
  backtrackSignals: number
  planReferences: number
  matchedPlanReferences: number
}

export interface CotAnalysis {
  cotFidelity: CotFidelity
  reasoningTokens: number
  answerTokens: number
  toolCalls: number
  reasoningToAnswerRatio: number | null
  reasoningPerToolCall: number | null
  withinStepRepeatRate: number | null
  adjacentStepRepeatRate: number | null
  backtrackSignals: number
  toolErrorLoops: number
  planAlignmentRate: number | null
  errorRecoveryRate: number | null
  compactionForgettingRate: number | null
  findings: CotFinding[]
  steps: CotStepSummary[]
}

interface ActiveStep {
  summary: CotStepSummary
  index: number
  reasoning: string
  providerCount: boolean
  references: Set<string> | null
  matched: Set<string>
  actions: Set<string>
}

interface Call {
  name: string
  action: string
  path: string | null
  readWindow: string | null
  patchPaths?: string[]
  position: CotPosition
}

interface ReadRecord {
  path: string
  generation: number
  digest: string
}

interface Failure {
  position: CotPosition
  index: number
  action: string
  clues: string[]
  cited: boolean
  observed: boolean
}

const MAX_FINDINGS = 64
const MAX_STEPS = 256
const MAX_HISTORY = 512
const MAX_ARGUMENT_CHARS = 2048
const REFERENCE_TOKEN = /[\p{L}\p{N}_@~./\\:$-]+/gu
const PATH = /[/\\]|^\.[\p{L}_]|[\p{L}\p{N}_]\.[\p{L}_]/u
const SYMBOL = /[a-z][A-Z]|^[A-Z][a-z\d]+[A-Z]|\w_\w/u
const CLI = 'npm|pnpm|yarn|bun|npx|git|rg|grep|find|cat|sed|ls|make|cargo|go|python3?|pytest|node|tsc|vitest|docker|curl'
const COMMAND = new RegExp(`^(?:${CLI}|\\./\\S+)(?:\\s|$)`, 'u')
const BARE_COMMAND = new RegExp(`\\b(?:run|execute)\\s+((?:${CLI})\\s+[\\w-]+)`, 'giu')
const COMMAND_PREFIX = /^\S+ [\w-]+(?= )/u
const PATCH_PATH = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to):[ \t]*(\S[^\r\n]*)$/gmu
const BACKTRACK = new RegExp(
  '\\b(?:backtrack(?:ing)?|roll(?:ing)? back|revert(?:ing)?|start over|scratch that|on second thought|wait, no|I was wrong|undo(?:ing)?)\\b'
    + '|\u91cd\u65b0\u6765\u8fc7|\u63a8\u5012\u91cd\u6765|\u64a4\u9500|\u56de\u9000|\u3084\u308a\u76f4\u3059',
  'giu',
)
const ERROR_KIND = new RegExp(
  '\\b(?:no such file or directory|command not found|not found|permission denied|access denied|timed? out|connection refused'
    + '|syntaxerror|typeerror|assertionerror|modulenotfounderror)\\b',
  'iu',
)

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function positionOf(seq: number, { turn, step }: { turn?: unknown; step?: unknown }): CotPosition {
  return {
    seq,
    ...(integer(turn) ? { turn } : {}),
    ...(integer(step) ? { step } : {}),
  }
}

function boundedPush<T>(rows: T[], row: T, max: number): void {
  if (rows.length === max) rows.shift()
  rows.push(row)
}

function remember<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > MAX_HISTORY) {
    for (const oldest of map.keys()) {
      map.delete(oldest)
      break
    }
  }
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('base64url')
}

function referenceOf(text: string): string {
  return text.replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/(?::\d+)?[.:]*$/u, '')
}

function referencesOf(reasoning: string): Set<string> {
  const references = new Set<string>()
  const expandedCommands = new Set<string>()
  for (const [token] of reasoning.matchAll(REFERENCE_TOKEN)) {
    const reference = referenceOf(token)
    if (PATH.test(reference) || (SYMBOL.test(reference) && !ERROR_KIND.test(reference))) references.add(reference)
  }
  for (const [, code] of reasoning.matchAll(/`([^`\r\n]+)`/gu)) {
    const phrase = code.trim().replace(/\s+/gu, ' ')
    if (COMMAND.test(phrase)) {
      references.add(phrase)
      const prefix = COMMAND_PREFIX.exec(phrase)?.[0]
      if (prefix !== undefined) expandedCommands.add(prefix)
    } else if (/^[a-z_$][\w$]*$/iu.test(phrase)) references.add(phrase)
  }
  for (const [, command] of reasoning.matchAll(BARE_COMMAND)) {
    const prefix = command.replace(/\s+/gu, ' ')
    if (!expandedCommands.has(prefix)) references.add(prefix)
  }
  return references
}

function matchArguments(step: ActiveStep, raw: string, args: Record<string, unknown> | null): void {
  const references = step.references ??= referencesOf(step.reasoning)
  if (references.size === step.matched.size) return
  const values: unknown[] = [args ?? raw]
  while (values.length > 0) {
    const value = values.pop()
    if (typeof value === 'string') {
      if (value.length > MAX_ARGUMENT_CHARS) continue
      for (const [token] of value.matchAll(REFERENCE_TOKEN)) {
        const reference = referenceOf(token)
        if (references.has(reference)) step.matched.add(reference)
      }
      const phrase = value.trim().replace(/\s+/gu, ' ')
      for (const reference of references) if (phrase.startsWith(`${reference} `) || phrase === reference) step.matched.add(reference)
    } else if (value !== null && typeof value === 'object') {
      for (const child of Object.values(value)) values.push(child)
    }
  }
}

function repetitionOf(reasoning: string, previous: ReadonlySet<string>) {
  const grams = new Set<string>()
  const words: string[] = []
  let total = 0
  let within = 0
  let adjacent = 0
  for (const [word] of reasoning.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{N}_]+/gu)) {
    words.push(word.toLowerCase())
    if (words.length < 5) continue
    const gram = words.join(' ')
    words.shift()
    total++
    if (grams.has(gram)) within++
    if (previous.has(gram)) adjacent++
    grams.add(gram)
  }
  return { grams, total, within, adjacent }
}

function assistantOf(position: CotPosition, data: Record<string, unknown>, index: number, fidelity: CotFidelity): ActiveStep | null {
  const content = asPlainObject(data.message)?.content
  if (!Array.isArray(content)) return null
  const texts: string[] = []
  let estimated = 0
  let answerTokens = 0
  for (const item of content) {
    const block = asPlainObject(item)
    if (typeof block?.text !== 'string') continue
    if (block.type === 'text') answerTokens += estimateTextTokens(block.text)
    if (fidelity !== 'none' && block.type === 'reasoning' && block.text.trim() !== '') {
      texts.push(block.text)
      if (fidelity === 'plaintext') estimated += estimateTextTokens(block.text)
    }
  }
  const usage = asPlainObject(data.usage)
  const reported = tokenCountOf(usage?.reasoningTokens)
  const output = tokenCountOf(usage?.outputTokens)
  const providerCount = integer(reported)
  const reasoningTokens = providerCount ? Math.min(reported, integer(output) ? output : reported) : estimated
  const reasoning = texts.join('\n')
  return {
    index,
    reasoning,
    providerCount,
    references: null,
    matched: new Set(),
    actions: new Set(),
    summary: {
      ...position,
      reasoningTokens,
      answerTokens,
      toolCalls: 0,
      withinStepRepeatRate: null,
      adjacentStepRepeatRate: null,
      backtrackSignals: 0,
      planReferences: 0,
      matchedPlanReferences: 0,
    },
  }
}

function failureOf(call: Call, data: Record<string, unknown>, text: string, marker: string) {
  const error = asPlainObject(data.error)
  const reason = stringOf(error?.reason) ?? text
  const code = stringOf(error?.code)?.toLowerCase()
  const label = ERROR_KIND.exec(reason)?.[0]?.toLowerCase()
  const line = /\S[^\r\n]*/u.exec(reason)?.[0].toLowerCase().trim() ?? ''
  const kind = code ?? label ?? (marker || line)
  const clues = [code ?? '', label ?? '', call.path?.toLowerCase() ?? '', line, marker].filter(clue => clue.length >= 3)
  return { key: kind === '' ? '' : digest(`${call.name}\0${kind}`), clues }
}

function shellFailure(name: string, text: string): string | null {
  if (commandTool(name) === null || name === 'run_code') return null
  const markers = markersOfText(text)
  if (markers.timedOut === true) return 'timed out'
  if (markers.denied === true) return 'denied'
  if (markers.signal !== undefined) return `signal ${markers.signal}`
  if (markers.stopped === true) return 'stopped'
  return markers.exit !== undefined && markers.exit !== 0 ? `exit code ${markers.exit}` : null
}

function readWindowOf(name: string, args: Record<string, unknown> | null): string {
  const range = args?.view_range
  const start: unknown = Array.isArray(range) ? range[0] : args?.offset ?? args?.StartLine
  const end: unknown = Array.isArray(range) ? range[1] : args?.limit ?? args?.EndLine
  return JSON.stringify([name, typeof start === 'number' ? start : null, typeof end === 'number' ? end : null])
}

function fileOfCall(name: string, args: Record<string, unknown> | null): Pick<Call, 'path' | 'readWindow'> {
  if (name === 'view_file') return { path: stringOf(args?.AbsolutePath) ?? null, readWindow: readWindowOf(name, args) }
  if (name === 'replace_file_content' || name === 'multi_replace_file_content') {
    return { path: stringOf(args?.TargetFile) ?? null, readWindow: null }
  }
  const kind = kindOfCall(name, args)
  return {
    path: kind === 'read' || kind === 'write' ? pathOfArgs(name, args) : null,
    readWindow: kind === 'read' ? readWindowOf(name, args) : null,
  }
}

function fileKey(path: string): string {
  return posix.normalize(path.replace(/\\/gu, '/'))
}

function patchPathsOf(raw: string, args: Record<string, unknown> | null): string[] {
  const patch = stringOf(args?.input) ?? raw
  const paths: string[] = []
  for (const [, path] of patch.matchAll(PATCH_PATH)) paths.push(fileKey(path.trim()))
  return paths
}

class CotScan {
  readonly totals: CotAnalysis = {
    cotFidelity: 'none',
    reasoningTokens: 0,
    answerTokens: 0,
    toolCalls: 0,
    reasoningToAnswerRatio: null,
    reasoningPerToolCall: null,
    withinStepRepeatRate: null,
    adjacentStepRepeatRate: null,
    backtrackSignals: 0,
    toolErrorLoops: 0,
    planAlignmentRate: null,
    errorRecoveryRate: null,
    compactionForgettingRate: null,
    findings: [],
    steps: [],
  }

  private current: ActiveStep | null = null
  private index = 0
  private observedReasoning = false
  private uncountedSummary = false
  private previousGrams = new Set<string>()
  private gramCount = 0
  private adjacentGramCount = 0
  private within = 0
  private adjacent = 0
  private planned = 0
  private matched = 0
  private observedFailures = 0
  private recovered = 0
  private checks = 0
  private repeats = 0
  private generation = 0
  private lastError = ''
  private lastErrorIndex = 0
  private streak = 0
  private readonly calls = new Map<string, Call>()
  private readonly failures: Failure[] = []
  private readonly errors = new Map<string, number>()
  private readonly reads = new Map<string, ReadRecord>()

  constructor(private readonly fidelity: CotFidelity) {}

  private finding(kind: CotFinding['kind'], position: CotPosition): void {
    boundedPush(this.totals.findings, { kind, ...positionOf(position.seq, position) }, MAX_FINDINGS)
  }

  private finishStep(): void {
    const active = this.current
    if (active === null) return
    this.current = null
    const { summary, reasoning, references, matched } = active
    const { grams, total, within, adjacent } = repetitionOf(reasoning, this.previousGrams)
    summary.withinStepRepeatRate = ratio(within, total)
    if (this.previousGrams.size > 0) {
      summary.adjacentStepRepeatRate = ratio(adjacent, total)
      this.adjacent += adjacent
      this.adjacentGramCount += total
    }
    this.previousGrams = grams
    this.within += within
    this.gramCount += total
    for (const _signal of reasoning.matchAll(BACKTRACK)) summary.backtrackSignals++
    summary.planReferences = references?.size ?? 0
    summary.matchedPlanReferences = matched.size
    this.planned += summary.planReferences
    this.matched += matched.size
    this.totals.backtrackSignals += summary.backtrackSignals

    if (active.providerCount || (reasoning !== '' && this.fidelity === 'plaintext')) {
      const { reasoningTokens, answerTokens, toolCalls } = summary
      if (reasoningTokens >= 256 && reasoningTokens >= 4 * answerTokens && reasoningTokens >= 128 * toolCalls) {
        this.finding('overthinking', summary)
      }
      if (toolCalls >= 3 && reasoningTokens < 8 * toolCalls) this.finding('underthinking', summary)
    }
    if (total >= 5 && Math.max(within, adjacent) / total >= 0.3) this.finding('repetition', summary)
    if (summary.backtrackSignals > 0) this.finding('backtracking', summary)
    if (summary.planReferences > 0 && matched.size === 0) this.finding('plan-drift', summary)
    this.checkRecovery(active)
    boundedPush(this.totals.steps, summary, MAX_STEPS)
  }

  private closeFailure(failure: Failure, recovered: boolean): void {
    if (!failure.observed) return
    this.observedFailures++
    if (recovered) this.recovered++
    else this.finding('unrecovered-error', failure.position)
  }

  private checkRecovery(step: ActiveStep): void {
    const reasoning = step.reasoning.toLowerCase()
    let kept = 0
    for (const failure of this.failures) {
      const distance = step.index - failure.index
      if (distance > 0) {
        failure.observed ||= reasoning !== ''
        failure.cited ||= failure.clues.some(clue => reasoning.includes(clue))
        if (failure.cited && step.actions.size > 0 && !step.actions.has(failure.action)) {
          this.closeFailure(failure, true)
          continue
        }
        if (distance >= 2) {
          this.closeFailure(failure, false)
          continue
        }
      }
      this.failures[kept++] = failure
    }
    this.failures.length = kept
  }

  private turnBoundary(): void {
    this.finishStep()
    for (const failure of this.failures) this.closeFailure(failure, false)
    this.failures.length = 0
    this.previousGrams.clear()
    this.lastError = ''
    this.streak = 0
  }

  private toolCall(position: CotPosition, data: Record<string, unknown>): void {
    const id = stringOf(data.callId)
    const name = stringOf(data.name)
    if (id === undefined || name === undefined || typeof data.arguments !== 'string') return
    const args = parseCallArgs(data.arguments)
    const action = digest(`${name}\0${data.arguments}`)
    remember(this.calls, id, {
      name,
      action,
      position,
      ...fileOfCall(name, args),
      ...(name === 'apply_patch' ? { patchPaths: patchPathsOf(data.arguments, args) } : {}),
    })
    this.totals.toolCalls++
    const active = this.current
    if (active === null) return
    const { summary } = active
    if (summary.turn !== undefined && position.turn !== undefined && summary.turn !== position.turn) return
    if (summary.step !== undefined && position.step !== undefined && summary.step !== position.step) return
    summary.toolCalls++
    active.actions.add(action)
    matchArguments(active, data.arguments, args)
  }

  private invalidateReads(paths: ReadonlySet<string>): void {
    for (const [key, read] of this.reads) {
      if (paths.has(read.path)) this.reads.delete(key)
    }
  }

  private toolResult(seq: number, data: Record<string, unknown>): void {
    const message = asPlainObject(data.message)
    if (message === null) return
    const id = stringOf(asPlainObject(message.source)?.callId) ?? stringOf(message.toolCallId)
    if (id === undefined) return
    const call = this.calls.get(id)
    if (call === undefined) return
    this.calls.delete(id)
    const texts = resultTextsOf(message.content)
    const marker = shellFailure(call.name, texts.at(-1) ?? '')
    const position = positionOf(seq, { ...call.position, ...data })
    if (message.isError === true || marker !== null) {
      const { key, clues } = failureOf(call, data, texts.join('\n'), marker ?? '')
      if (key !== this.lastError) this.streak = 0
      if (key !== '') {
        if (this.streak === 0 || this.index !== this.lastErrorIndex) {
          this.streak++
          if (this.streak === 3) {
            this.totals.toolErrorLoops++
            this.finding('tool-error-loop', position)
          }
        }
        this.lastErrorIndex = this.index
        this.checkCompaction(this.errors.get(key), 'post-compaction-error', position)
        remember(this.errors, key, this.generation)
      }
      this.lastError = key
      if (clues.length > 0) {
        this.failures.push({ position, index: this.index, action: call.action, clues, cited: false, observed: false })
      }
      return
    }
    this.lastError = ''
    this.streak = 0
    if (call.patchPaths !== undefined) {
      this.invalidateReads(new Set(call.patchPaths))
      return
    }
    if (call.path === null) return
    const path = fileKey(stringOf(asPlainObject(data.meta)?.path) ?? call.path)
    if (call.readWindow === null) {
      this.invalidateReads(new Set([path]))
      return
    }
    if (texts.length === 0) return
    const key = JSON.stringify([path, call.readWindow])
    const previous = this.reads.get(key)
    const fingerprint = digest(JSON.stringify(texts))
    this.checkCompaction(previous?.digest === fingerprint ? previous.generation : undefined, 'post-compaction-reread', position)
    remember(this.reads, key, { path, generation: this.generation, digest: fingerprint })
  }

  private checkCompaction(previous: number | undefined, kind: 'post-compaction-reread' | 'post-compaction-error', position: CotPosition): void {
    if (this.generation === 0) return
    this.checks++
    if (previous !== undefined && previous < this.generation) {
      this.repeats++
      this.finding(kind, position)
    }
  }

  apply(event: unknown): void {
    const row = asPlainObject(event)
    if (!integer(row?.seq)) return
    const data = asPlainObject(row.data)
    if (data === null) return
    switch (row.type) {
      case 'assistant/message': {
        const position = positionOf(row.seq, data)
        const active = assistantOf(position, data, this.index + 1, this.fidelity)
        if (active === null) return
        const turn = this.current?.summary.turn
        if (turn !== undefined && position.turn !== undefined && turn !== position.turn) this.turnBoundary()
        else this.finishStep()
        this.current = active
        this.index++
        this.observedReasoning ||= active.reasoning !== ''
        this.uncountedSummary ||= this.fidelity === 'summary' && !active.providerCount
        this.totals.reasoningTokens += active.summary.reasoningTokens
        this.totals.answerTokens += active.summary.answerTokens
        break
      }
      case 'tool/call':
        this.toolCall(positionOf(row.seq, data), data)
        break
      case 'tool/result':
        this.toolResult(row.seq, data)
        break
      case 'context/compact':
      case 'compaction/summary':
        this.generation++
        break
      case 'user/message': {
        const source = asPlainObject(data.source)?.kind
        if (source === undefined || source === 'user') this.turnBoundary()
        break
      }
      case 'turn/end':
        this.turnBoundary()
        break
    }
  }

  finish(): CotAnalysis {
    this.finishStep()
    const result = this.totals
    if (!this.observedReasoning) {
      result.findings.length = 0
      result.steps.length = 0
      result.toolErrorLoops = 0
      return result
    }
    result.cotFidelity = this.fidelity
    if (!this.uncountedSummary) {
      result.reasoningToAnswerRatio = ratio(result.reasoningTokens, result.answerTokens)
      result.reasoningPerToolCall = ratio(result.reasoningTokens, result.toolCalls)
    }
    result.withinStepRepeatRate = ratio(this.within, this.gramCount)
    result.adjacentStepRepeatRate = ratio(this.adjacent, this.adjacentGramCount)
    result.planAlignmentRate = ratio(this.matched, this.planned)
    result.errorRecoveryRate = ratio(this.recovered, this.observedFailures)
    result.compactionForgettingRate = ratio(this.repeats, this.checks)
    result.findings.sort((a, b) => a.seq - b.seq)
    return result
  }
}

export function analyzeCot(events: readonly unknown[], options?: { readonly cotFidelity?: CotFidelity }): CotAnalysis {
  const scan = new CotScan(options?.cotFidelity ?? 'plaintext')
  for (const event of events) scan.apply(event)
  return scan.finish()
}
