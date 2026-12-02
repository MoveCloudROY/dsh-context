import { commandArgsRecordOf, commandProgramsOf, markersOfText, outcomeOfMarkers } from '../../shared/commands'
import { asPlainObject, stringOf } from '../../shared/decode'
import { estimateTextTokens, ROLE_OVERHEAD } from '../../shared/estimate'
import { kindOfCall, pathOfArgs } from '../../shared/fileOps'
import { skillNameOf } from '../foldInjections'
import { replaceRangeOf } from '../logShapes'

export interface SkillToolSuccess {
  successful: number
  total: number
  rate: number | null
}

export interface SkillUsageRow {
  name: string
  loadedSeq: number
  loads: number
  reloadsAfterCompaction: number
  skillTokens: number
  residencyTokens: number
  actionUses: number
  replyReferences: number
  utilization: 'active' | 'referenced' | 'unused'
  before: SkillToolSuccess
  after: SkillToolSuccess
  roi: number | null
}

export interface SkillFinding {
  kind: 'unused' | 'reload-after-compaction'
  name: string
  loadedSeq: number
}

export interface SkillAnalysis {
  steps: number
  distinctSkills: number
  loads: number
  reloadsAfterCompaction: number
  skillTokens: number
  residencyTokens: number
  rows: SkillUsageRow[]
  findings: SkillFinding[]
}

interface SkillEvent {
  readonly type: string
  readonly seq: number
  readonly data?: unknown
  readonly surfaceOp?: unknown
}

interface SkillOptions {
  readonly sortBy?: 'residency' | 'roi'
  readonly maxRows?: number
  readonly maxFindings?: number
}

interface Outcomes {
  successful: number
  total: number
}

interface Skill {
  name: string
  loadedSeq: number
  loads: number
  skillTokens: number
  residencyTokens: number
  actionUses: number
  replyReferences: number
  reloadsAfterCompaction: number
  firstReloadSeq: number | null
  epoch: number
  before: Outcomes
}

interface Exposure {
  skill: Skill
  tokens: number
  start: number
  terms: Set<string>
}

interface Call {
  name: string
  skill?: string
  file?: { name: string; directory: string }
  shell: boolean
  dispatched: boolean
}

interface ProgramSkill {
  skill: Skill
  terms: Set<string>
}

const MAX_ROWS = 256
const MAX_FINDINGS = 64
const MAX_PENDING = 512
const SURFACE_EVENTS = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])
const GENERIC_PROGRAMS = new Set([
  'shell', 'sh', 'bash', 'git', 'ls', 'cat', 'cd', 'echo', 'pwd', 'rg', 'grep', 'sed', 'awk', 'find', 'mkdir', 'rm', 'cp', 'mv',
  'head', 'tail', 'node', 'python', 'python3',
])
const SKILL_FILE = /(?:^|\/)([^/]+)\/SKILL\.md$/i
const SHELL_READ = new RegExp(
  String.raw`^(?:cat|head|tail|nl|sed[ \t]+-n)(?:[ \t]+(?:-{1,2}[A-Za-z0-9-]*|\d+|'[\d,$]+p'|"[\d,$]+p"))*`
  + String.raw`[ \t]+("[^"$\x60\n]+"|'[^'\n]+'|[\w.~/\\:@+-]+)$`,
)
const SKILL_FRAME = /<skill_content\s+name="[^"]+"[^>]*>[\s\S]*?<\/skill_content>/g
const CLAUDE_BASE = /^Base directory for this skill: ([^\r\n]+)/m
const RESOURCE_PATH = /[\w.~+-]*(?:[/\\][\w.@~+-]+)+|\b[\w-]+\.(?:py|sh|js|ts|json|md|yml|yaml)\b/g

function limitOf(value: number | undefined, max: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(0, Math.floor(value))) : max
}

function trimPending(pending: Map<string, unknown> | Set<string>): void {
  if (pending.size <= MAX_PENDING) return
  for (const oldest of pending.keys()) {
    pending.delete(oldest)
    break
  }
}

function textOf(value: unknown, includeDerived = false): string[] {
  if (typeof value === 'string') return value === '' ? [] : [value]
  if (!Array.isArray(value)) return []
  const texts: string[] = []
  for (const raw of value) {
    const block = asPlainObject(raw)
    if (block?.type !== 'text' || (block.derived === true && !includeDerived)) continue
    const text = stringOf(block.text)
    if (text !== undefined) texts.push(text)
  }
  return texts
}

function tokensOf(texts: readonly string[]): number {
  return texts.length === 0 ? 0 : texts.reduce((sum, text) => sum + estimateTextTokens(text), ROLE_OVERHEAD)
}

function normalizedPath(path: string): string {
  return path.trim().replaceAll('\\', '/').replace(/\/$/, '').replace(/^\.\//, '')
}

function shellPathOf(command: string | undefined, workdir: string | undefined): string | undefined {
  if (command === undefined) return undefined
  const match = SHELL_READ.exec(command.trim())
  if (match === null) return undefined
  const path = normalizedPath(match[1].replace(/^(['"])(.*)\1$/, '$2'))
  return path.toLowerCase() === 'skill.md' && workdir !== undefined ? normalizedPath(workdir) + '/' + path : path
}

function skillFileOf(path: string | undefined): { name: string; directory: string } | undefined {
  if (path === undefined) return undefined
  const normalized = normalizedPath(path)
  const name = SKILL_FILE.exec(normalized)?.[1]
  return name === undefined || name === '.' || name === '..'
    ? undefined
    : { name, directory: normalized.slice(0, normalized.lastIndexOf('/')) }
}

function toolPath(name: string, args: Record<string, unknown> | null): string | undefined {
  return pathOfArgs(name, args) ?? stringOf(args?.Path) ?? stringOf(args?.AbsolutePath)
}

function callOf(name: string, args: Record<string, unknown> | null): Call {
  const shell = name === 'bash' || name === 'exec_command' || name === 'shell_command'
  const command = stringOf(args?.command) ?? stringOf(args?.cmd)
  const read = kindOfCall(name, args) === 'read' || name === 'read_file' || name === 'view_file'
  const file = skillFileOf(shell ? shellPathOf(command, stringOf(args?.workdir)) : read ? toolPath(name, args) : undefined)
  const skill = name === 'skill' ? stringOf(args?.skill) ?? stringOf(args?.name) : undefined
  return { name, shell, dispatched: false, ...(skill === undefined ? {} : { skill }), ...(file === undefined ? {} : { file }) }
}

function word(value: string): string {
  return 'word:' + value.toLowerCase()
}

function pathTerm(value: string): string {
  return 'path:' + normalizedPath(value)
}

function addPath(terms: Set<string>, path: string): void {
  let current = normalizedPath(path)
  while (current !== '') {
    terms.add(pathTerm(current))
    current = current.slice(0, Math.max(0, current.lastIndexOf('/')))
  }
}

function addPaths(terms: Set<string>, text: string): void {
  for (const match of text.matchAll(RESOURCE_PATH)) addPath(terms, match[0].replace(/\.+$/, ''))
}

function usageTerms(texts: readonly string[]): Set<string> {
  const terms = new Set<string>()
  for (const text of texts) {
    for (const match of text.matchAll(/[\w]+(?:[-.:][\w]+)*/g)) terms.add(word(match[0]))
    addPaths(terms, text)
  }
  return terms
}

function actionTerms(name: string, args: Record<string, unknown> | null): Set<string> {
  const terms = new Set([word(name)])
  const path = toolPath(name, args)
  if (path !== undefined) addPath(terms, path)
  const command = stringOf(args?.command) ?? stringOf(args?.cmd) ?? stringOf(args?.code)
  if (command !== undefined) {
    addPaths(terms, command)
    for (const program of commandProgramsOf(name === 'pwsh' ? 'pwsh' : 'bash', command)) terms.add(word(program))
  }
  return terms
}

function addInstructionPrograms(terms: Set<string>, command: string): void {
  for (const program of commandProgramsOf('bash', command)) {
    if (!GENERIC_PROGRAMS.has(program.toLowerCase())) terms.add(word(program))
  }
}

function instructionTerms(name: string, texts: readonly string[], directory: string | undefined): Set<string> {
  const terms = new Set([word(name)])
  if (directory !== undefined) terms.add(pathTerm(directory))
  for (const text of texts) {
    const base = directory ?? CLAUDE_BASE.exec(text)?.[1]
    if (base !== undefined) terms.add(pathTerm(base))
    for (const match of text.matchAll(RESOURCE_PATH)) {
      const path = normalizedPath(match[0].replace(/\.+$/, ''))
      terms.add(pathTerm(path))
      if (base !== undefined && !/^(?:\/|~\/|[a-z]:\/)/i.test(path)) terms.add(pathTerm(base + '/' + path))
    }
    for (const match of text.matchAll(/```(?:bash|sh|shell|zsh)\s*\n([\s\S]*?)```/gi)) {
      addInstructionPrograms(terms, match[1])
    }
    for (const match of text.matchAll(/\b(?:run|execute)\s+(?:the command\s+)?`([^`\r\n]+)`/gi)) {
      addInstructionPrograms(terms, match[1])
    }
    for (const match of text.matchAll(/(?:\btool\s+)?`([\w.-]+)`(?:\s+tool\b)?/gi)) {
      if (match[0] !== `\`${match[1]}\``) terms.add(word(match[1]))
    }
  }
  return terms
}

function framesOf(texts: readonly string[]): { name: string; text: string }[] {
  const frames: { name: string; text: string }[] = []
  for (const text of texts) {
    for (const match of text.matchAll(SKILL_FRAME)) {
      const name = skillNameOf({ content: [{ type: 'text', text: match[0] }] }).trim()
      if (name !== '') frames.push({ name, text: match[0] })
    }
  }
  return frames
}

function toolSuccess(counts: Outcomes): SkillToolSuccess {
  return { ...counts, rate: counts.total === 0 ? null : counts.successful / counts.total }
}

function addOutcome(counts: Outcomes, error: boolean): void {
  counts.total++
  if (!error) counts.successful++
}

function resultError(message: Record<string, unknown>, shell: boolean): boolean | null {
  if (!shell) return message.isError === true
  const markers = markersOfText(textOf(message.content, true).join('\n'))
  return markers.backgroundAck === true ? null : outcomeOfMarkers(markers, message.isError === true).status !== 'completed'
}

function shellContent(texts: string[]): string[] {
  return texts.map(text => text.replace(/^Chunk ID: [^\n]*\n[\s\S]*?\n(?:Final output|Output):\r?\n/, ''))
    .filter(text => text !== '')
}

function stepKeyOf(data: Record<string, unknown> | null): string | null {
  return Number.isSafeInteger(data?.turn) && Number.isSafeInteger(data?.step) ? `${String(data?.turn)}:${String(data?.step)}` : null
}

function roiOf(row: SkillUsageRow): number {
  return row.roi ?? -1
}

export function analyzeSkills(events: readonly SkillEvent[], options: SkillOptions = {}): SkillAnalysis {
  const skills = new Map<string, Skill>()
  const calls = new Map<string, Call>()
  const dispatches = new Set<string>()
  const claudeLoads = new Map<string, Skill>()
  const programLoads = new Map<string, Map<string, ProgramSkill>>()
  const surface = new Map<number, Exposure[]>()
  const index = new Map<string, Set<Exposure>>()
  const outcomes: Outcomes = { successful: 0, total: 0 }
  let stepKey: string | null = null
  let steps = 0
  let epoch = 0

  function recordLoad(name: string, seq: number, tokens: number): Skill {
    let skill = skills.get(name)
    if (skill === undefined) {
      skill = {
        name,
        loadedSeq: seq,
        loads: 0,
        skillTokens: 0,
        residencyTokens: 0,
        actionUses: 0,
        replyReferences: 0,
        reloadsAfterCompaction: 0,
        firstReloadSeq: null,
        epoch,
        before: { ...outcomes },
      }
      skills.set(name, skill)
    } else if (skill.epoch !== epoch) {
      skill.reloadsAfterCompaction++
      skill.firstReloadSeq ??= seq
      skill.epoch = epoch
    }
    skill.loads++
    skill.skillTokens += tokens
    return skill
  }

  function expose(skill: Skill, seq: number, texts: readonly string[], directory?: string): void {
    const exposure: Exposure = { skill, start: steps, tokens: tokensOf(texts), terms: instructionTerms(skill.name, texts, directory) }
    const atSeq = surface.get(seq)
    if (atSeq === undefined) surface.set(seq, [exposure])
    else atSeq.push(exposure)
    for (const term of exposure.terms) {
      const entries = index.get(term)
      if (entries === undefined) index.set(term, new Set([exposure]))
      else entries.add(exposure)
    }
  }

  function retire(seq: number): void {
    const atSeq = surface.get(seq)
    if (atSeq === undefined) return
    for (const exposure of atSeq) {
      exposure.skill.residencyTokens += exposure.tokens * (steps - exposure.start)
      for (const term of exposure.terms) {
        const entries = index.get(term)
        entries?.delete(exposure)
        if (entries?.size === 0) index.delete(term)
      }
    }
    surface.delete(seq)
  }

  function noteUse(terms: Set<string>, field: 'actionUses' | 'replyReferences', root?: string): void {
    const matched = new Set<Skill>()
    for (const term of terms) {
      const entries = index.get(term)
      if (entries !== undefined) for (const exposure of entries) matched.add(exposure.skill)
    }
    const program = root === undefined ? undefined : programLoads.get(root)
    if (program !== undefined) {
      for (const { skill, terms: instructions } of program.values()) {
        for (const term of terms) {
          if (!instructions.has(term)) continue
          matched.add(skill)
          break
        }
      }
    }
    for (const skill of matched) skill[field]++
  }

  function apply(event: SkillEvent): void {
    const { type, seq } = event
    if (!Number.isSafeInteger(seq) || seq < 0) return
    const data = asPlainObject(event.data)
    const replacement = SURFACE_EVENTS.has(type) ? replaceRangeOf(event.surfaceOp) : null
    if (replacement !== null) {
      const message = type === 'user/message' ? data : asPlainObject(data?.message)
      if (message === null) return
      const { start, end } = replacement
      if (start === end) retire(start)
      else {
        for (const exposed of surface.keys()) {
          if (exposed >= start && exposed <= end) retire(exposed)
        }
      }
      if (type === 'tool/result') return
    }
    if (type === 'compaction/summary' || type === 'context/compact') {
      for (const loadedSeq of surface.keys()) retire(loadedSeq)
      claudeLoads.clear()
      programLoads.clear()
      epoch++
      return
    }
    if (type === 'compaction/prune') {
      if (Array.isArray(data?.shadowedSeqs)) for (const removed of data.shadowedSeqs) retire(removed as number)
      return
    }
    if (type === 'turn/end') {
      calls.clear()
      dispatches.clear()
      claudeLoads.clear()
      programLoads.clear()
      stepKey = null
      return
    }
    if (type === 'assistant/message' || type === 'assistant/attempt') {
      const message = asPlainObject(data?.message)
      if (type === 'assistant/message' && message === null) return
      if (type === 'assistant/attempt' && !Array.isArray(data?.stream)) return
      const nextKey = stepKeyOf(data)
      if (nextKey === null || nextKey !== stepKey) steps++
      stepKey = nextKey
      if (index.size > 0) noteUse(usageTerms(textOf(message?.content)), 'replyReferences')
      return
    }
    if (type === 'user/message' || type === 'developer/message') {
      const message = type === 'user/message' ? data : asPlainObject(data?.message)
      const source = asPlainObject(message?.source)
      if (source?.kind === 'user' || source?.kind === 'skill-catalog' || source?.form === 'recall') return
      const texts = textOf(message?.content)
      const invoked = source?.kind === 'skill-invocation' ? stringOf(source.name) : undefined
      if (invoked !== undefined) {
        expose(recordLoad(invoked, seq, tokensOf(texts)), seq, texts)
        return
      }
      if (source?.plugin === 'claude') {
        const base = CLAUDE_BASE.exec(texts.join('\n'))?.[1]
        if (base !== undefined) {
          const directory = normalizedPath(base)
          const name = directory.slice(directory.lastIndexOf('/') + 1)
          if (name !== '') {
            const loaded = claudeLoads.get(name) ?? recordLoad(name, seq, 0)
            claudeLoads.delete(name)
            loaded.skillTokens += tokensOf(texts)
            expose(loaded, seq, texts, directory)
            return
          }
        }
      }
      for (const frame of framesOf(texts)) expose(recordLoad(frame.name, seq, tokensOf([frame.text])), seq, [frame.text])
      return
    }
    if (type === 'tool/call' || type === 'tool/ptc-dispatch-start' || type === 'tool/ptc-dispatch') {
      const rawName = stringOf(data?.name)
      if (rawName === undefined) return
      const name = rawName.toLowerCase()
      const args = commandArgsRecordOf(data?.arguments)
      const call = callOf(name, args)
      const callId = stringOf(data?.callId)
      const subId = stringOf(data?.subCallId)
      const root = stringOf(data?.rootCallId) ?? stringOf(data?.parentCallId)
      const loader = name === 'skill' || call.file !== undefined
      const started = type === 'tool/ptc-dispatch' && subId !== undefined && dispatches.delete(subId)
      if (!loader && !started && (index.size > 0 || programLoads.size > 0)) noteUse(actionTerms(name, args), 'actionUses', root)
      if (type === 'tool/call') {
        if (callId !== undefined) {
          calls.set(callId, call)
          trimPending(calls)
        }
        return
      }
      if (type === 'tool/ptc-dispatch-start') {
        if (subId !== undefined) {
          dispatches.add(subId)
          trimPending(dispatches)
        }
        return
      }
      const failed = data?.isError === true
      const parent = root === undefined ? undefined : calls.get(root)
      if (parent !== undefined) parent.dispatched = true
      if (!loader) {
        addOutcome(outcomes, failed)
        return
      }
      if (failed) return
      const texts = textOf(data?.content)
      const skillName = stringOf(skillNameOf(data)) ?? call.skill ?? call.file?.name
      if (skillName === undefined) return
      const skill = recordLoad(skillName, seq, tokensOf(texts))
      if (root !== undefined) {
        let program = programLoads.get(root)
        if (program === undefined) {
          program = new Map()
          programLoads.set(root, program)
          trimPending(programLoads)
        }
        program.set(word(skill.name), { skill, terms: instructionTerms(skill.name, texts, call.file?.directory) })
        trimPending(program)
      }
      return
    }
    if (type !== 'tool/result') return
    const message = asPlainObject(data?.message)
    if (message === null) return
    const callId = stringOf(message.toolCallId) ?? stringOf(asPlainObject(message.source)?.callId)
    const call = callId === undefined ? undefined : calls.get(callId)
    const program = callId === undefined ? undefined : programLoads.get(callId)
    if (callId !== undefined) {
      calls.delete(callId)
      programLoads.delete(callId)
    }
    const error = resultError(message, call?.shell === true)
    const readable = call === undefined || call.name === 'skill' || call.file !== undefined || program !== undefined
    const texts = readable ? textOf(message.content) : []
    const frames = call === undefined || call.name === 'skill' || program !== undefined ? framesOf(texts) : []
    if (frames.length > 0) {
      for (const frame of frames) {
        const loaded = program?.get(word(frame.name))?.skill
        if (loaded !== undefined || (program === undefined && error === false)) {
          expose(loaded ?? recordLoad(frame.name, seq, tokensOf([frame.text])), seq, [frame.text])
        }
      }
      return
    }
    if (call === undefined || error === null) return
    const name = call.skill ?? call.file?.name
    if (call.name === 'skill' || call.file !== undefined) {
      if (error || name === undefined) return
      const body = call.shell ? shellContent(texts) : texts
      const awaitingClaude = body.length === 1 && /^Launching skill:\s*/i.test(body[0])
      const tokens = awaitingClaude ? 0 : tokensOf(body)
      const skill = recordLoad(name, seq, tokens)
      if (awaitingClaude) {
        claudeLoads.set(name.slice(name.lastIndexOf(':') + 1), skill)
        trimPending(claudeLoads)
      } else expose(skill, seq, body, call.file?.directory)
      return
    }
    if (!call.dispatched) addOutcome(outcomes, error)
  }

  for (const event of events) {
    try {
      apply(event)
    } catch {
      continue
    }
  }
  for (const seq of surface.keys()) retire(seq)

  const analysis: SkillAnalysis = {
    steps, distinctSkills: skills.size, loads: 0, reloadsAfterCompaction: 0, skillTokens: 0, residencyTokens: 0, rows: [], findings: [],
  }
  for (const skill of skills.values()) {
    const { name, loadedSeq, loads, reloadsAfterCompaction, skillTokens, residencyTokens, actionUses, replyReferences, before } = skill
    analysis.loads += loads
    analysis.reloadsAfterCompaction += reloadsAfterCompaction
    analysis.skillTokens += skillTokens
    analysis.residencyTokens += residencyTokens
    analysis.rows.push({
      name,
      loadedSeq,
      loads,
      reloadsAfterCompaction,
      skillTokens,
      residencyTokens,
      actionUses,
      replyReferences,
      utilization: actionUses > 0 ? 'active' : replyReferences > 0 ? 'referenced' : 'unused',
      before: toolSuccess(before),
      after: toolSuccess({ successful: outcomes.successful - before.successful, total: outcomes.total - before.total }),
      roi: residencyTokens > 0 ? actionUses / residencyTokens : null,
    })
  }
  analysis.rows.sort((a, b) =>
    (options.sortBy === 'roi' ? roiOf(b) - roiOf(a) : 0)
    || b.residencyTokens - a.residencyTokens || a.loadedSeq - b.loadedSeq)
  const maxFindings = limitOf(options.maxFindings, MAX_FINDINGS)
  for (const row of analysis.rows) {
    if (analysis.findings.length === maxFindings) break
    if (row.utilization === 'unused' && row.residencyTokens > 0) analysis.findings.push({ kind: 'unused', name: row.name, loadedSeq: row.loadedSeq })
    const reloadSeq = skills.get(row.name)?.firstReloadSeq
    if (typeof reloadSeq === 'number' && analysis.findings.length < maxFindings) {
      analysis.findings.push({ kind: 'reload-after-compaction', name: row.name, loadedSeq: reloadSeq })
    }
  }
  analysis.rows.length = Math.min(analysis.rows.length, limitOf(options.maxRows, MAX_ROWS))
  return analysis
}
