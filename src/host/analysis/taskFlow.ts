import { commandArgsRecordOf, commandProgramsOf, commandTool, exitOfJobDetail, markersOfText, outcomeOfMarkers } from '../../shared/commands'
import { asPlainObject, stringOf } from '../../shared/decode'
import { kindOfCall, pathOfArgs } from '../../shared/fileOps'
import { jobCallIdOf, resultTextsOf } from '../foldCommands'
import { tokenCountOf } from '../foldMetering'

type Phase = 'explore' | 'plan' | 'implement' | 'verify' | 'fix' | 'deliver'
type TaskSource = 'goal' | 'todo' | 'team' | 'claude-todo' | 'claude-task' | 'codex-plan' | 'antigravity-task'
type TaskStatus = 'pending' | 'in_progress' | 'paused' | 'blocked' | 'completed' | 'cancelled' | 'ended'
type SnapshotSource = 'todo' | 'claude-todo' | 'codex-plan'
type Row = Record<string, unknown>
type Point = { seq: number; time: number }

export interface TaskRecord {
  id: string
  source: TaskSource
  title: string
  status: TaskStatus
  createdSeq: number
  startSeq?: number
  endSeq?: number
  elapsedMs: number
  tokens: number
  steps: number
  files: string[]
  filesTruncated?: true
}

export interface PhaseSegment {
  phase: Phase
  startSeq: number
  endSeq: number
  elapsedMs: number
  tokens: number
  steps: number
  taskId?: string
  contextDelta?: number
}

export interface PhaseTransition {
  from: Phase
  to: Phase
  count: number
}

export type TaskFlowFinding =
  | { kind: 'rework-loop'; seq: number; cycles: number }
  | { kind: 'unverified-changes'; seq: number; changes: number }
  | { kind: 'context-growth'; seq: number; phase: Phase; startSeq: number; tokens: number; taskId?: string }

export interface TaskFlowAnalysis {
  tasks: TaskRecord[]
  phases: PhaseSegment[]
  transitions: PhaseTransition[]
  findings: TaskFlowFinding[]
  taskCount: number
  phaseCount: number
  reworkCycles: number
  unverifiedChanges: number
  contextSamples: number
}

interface TaskFlowOptions {
  maxTasks?: number
  maxPhases?: number
  maxFiles?: number
}

function limit(value: number | undefined, max: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) ? Math.max(0, Math.min(max, value)) : max
}

const LIST_STATUSES = new Map<string, TaskStatus>([
  ['pending', 'pending'], ['in_progress', 'in_progress'], ['completed', 'completed'],
])

const TASK_STATUSES = new Map<string, TaskStatus>([...LIST_STATUSES, ['deleted', 'cancelled']])
const GOAL_STATUSES = new Map<string, TaskStatus>([
  ['active', 'in_progress'], ['paused', 'paused'], ['blocked', 'blocked'], ['complete', 'completed'],
])

const GOAL_OPERATIONS = new Map<string, TaskStatus>([
  ['create', 'in_progress'], ['resume', 'in_progress'], ['pause', 'paused'], ['block', 'blocked'], ['complete', 'completed'],
])

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' ? stringOf(value.trim()) : undefined
}

function statusOf(value: unknown, statuses = TASK_STATUSES): TaskStatus | undefined {
  return statuses.get(typeof value === 'string' ? value : '')
}

function terminal(status: TaskStatus): boolean {
  return status === 'completed' || status === 'cancelled' || status === 'ended'
}

type TaskEntry = {
  row: TaskRecord
  retained: boolean
  since?: { time: number; tokens: number; steps: number; metered: boolean }
}

type TaskChange = { key: string; title: string; status: TaskStatus }

const EXPLICIT_TASKS_MAX = 512
const PENDING_CALLS_MAX = 512

function snapshotOf(value: unknown, label: string, allowRepeatedTitles = false): TaskChange[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items: TaskChange[] = []
  const occurrences = new Map<string, number>()
  for (const valueOfItem of value as unknown[]) {
    const item = asPlainObject(valueOfItem)
    const title = textOf(item?.[label])
    const status = statusOf(item?.status, LIST_STATUSES)
    if (title === undefined || status === undefined) return undefined
    const id = textOf(item?.id)
    const identity = JSON.stringify([id ?? null, id === undefined ? title : null])
    const index = occurrences.get(identity) ?? 0
    if (index > 0 && (!allowRepeatedTitles || id !== undefined)) return undefined
    occurrences.set(identity, index + 1)
    items.push({ key: JSON.stringify([identity, index]), title, status })
  }
  return items
}

class Tasks {
  readonly rows: TaskEntry[] = []
  readonly todo = new Map<string, TaskEntry>()
  readonly claudeTodo = new Map<string, TaskEntry>()
  readonly codexPlan = new Map<string, TaskEntry>()
  readonly explicit = new Map<string, TaskEntry>()
  readonly active = new Set<TaskEntry>()
  count = 0
  tokens = 0
  steps = 0
  boundary?: { title: string; entry: TaskEntry }

  constructor(readonly maxTasks: number, readonly maxFiles: number) {}

  create(point: Point, source: TaskSource, title: string, status: TaskStatus): TaskEntry {
    const id = `${source}:${++this.count}`
    const entry: TaskEntry = {
      row: { id, source, title: title.slice(0, 512), status, createdSeq: point.seq, elapsedMs: 0, tokens: 0, steps: 0, files: [] },
      retained: this.maxTasks > 0,
    }
    if (entry.retained) {
      const index = (this.count - 1) % this.maxTasks
      if (index < this.rows.length) {
        const evicted = this.rows[index]
        evicted.retained = false
        evicted.row.files.length = 0
      }
      this.rows[index] = entry
    }
    return entry
  }

  update(point: Point, entry: TaskEntry, status: TaskStatus, title?: string, metered = true): void {
    const { row } = entry
    if (title !== undefined) row.title = title.slice(0, 512)
    row.status = status
    if (entry.since !== undefined && (status !== 'in_progress' || entry.since.metered !== metered)) this.finish(entry, point)
    if (status === 'in_progress') {
      if (entry.since === undefined) {
        row.startSeq ??= point.seq
        entry.since = { time: point.time, tokens: this.tokens, steps: this.steps, metered }
      }
      if (metered) this.active.add(entry)
    }
    if (terminal(status)) row.endSeq ??= point.seq
    else delete row.endSeq
  }

  finish(entry: TaskEntry, point: Point): void {
    this.meter(entry, point)
    delete entry.since
    this.active.delete(entry)
  }

  meter(entry: TaskEntry, point: Point): void {
    const since = entry.since
    if (since === undefined) return
    const { row } = entry
    row.elapsedMs += Math.max(0, point.time - since.time)
    if (!since.metered) return
    row.tokens += this.tokens - since.tokens
    row.steps += this.steps - since.steps
  }

  change(point: Point, source: TaskSource, key: string, status: TaskStatus, title?: string, metered = true): void {
    const identity = JSON.stringify([source, key])
    let entry = this.explicit.get(identity)
    if (entry === undefined) {
      if (title === undefined) return
      entry = this.create(point, source, title, status)
      this.explicit.set(identity, entry)
      if (this.explicit.size > EXPLICIT_TASKS_MAX) {
        for (const [oldest, evicted] of this.explicit) {
          this.explicit.delete(oldest)
          this.finish(evicted, point)
          break
        }
      }
    }
    this.update(point, entry, status, title, metered)
  }

  snapshot(point: Point, source: SnapshotSource, items: readonly TaskChange[]): void {
    const entries = { todo: this.todo, 'claude-todo': this.claudeTodo, 'codex-plan': this.codexPlan }[source]
    const present = new Set<string>()
    for (const { key, title, status } of items) {
      present.add(key)
      const entry = entries.get(key) ?? this.create(point, source, title, status)
      this.update(point, entry, status, title)
      entries.set(key, entry)
    }
    for (const [key, entry] of entries) {
      if (present.has(key)) continue
      if (!terminal(entry.row.status)) this.update(point, entry, 'ended')
      entries.delete(key)
    }
  }

  openedBoundary(point: Point, title: string, status: TaskStatus): void {
    if (this.boundary !== undefined && this.boundary.title !== title) {
      const { entry } = this.boundary
      if (!terminal(entry.row.status)) this.update(point, entry, 'ended')
      delete this.boundary
    }
    const entry = this.boundary?.entry ?? this.create(point, 'antigravity-task', title, status)
    this.update(point, entry, status)
    this.boundary = { title, entry }
  }

  currentId(): string | undefined {
    let task: TaskEntry | undefined
    let goal: TaskEntry | undefined
    for (const entry of this.active) {
      if (entry.row.source === 'goal') goal = entry
      else task = entry
    }
    return (task ?? goal)?.row.id
  }

  file(path: string): void {
    const name = path.slice(0, 1024)
    for (const { row, retained } of this.active) {
      if (!retained || row.filesTruncated === true) continue
      if (row.files.includes(name)) continue
      if (row.files.length < this.maxFiles) row.files.push(name)
      else row.filesTruncated = true
    }
  }
}

const VERIFY_TOOLS = new Set(['run_tests', 'test', 'lint', 'typecheck'])
const VERIFY_PROGRAMS = new Set([
  'vitest', 'jest', 'pytest', 'unittest', 'tsc', 'eslint', 'oxlint', 'ruff', 'mypy', 'clippy', 'pylint',
  'shellcheck', 'bats', 'ctest', 'rspec', 'phpunit', 'luacheck', 'invoke-pester',
])
const VERIFY_RUNNER = /^(?:npm|npx|pnpm|yarn|bun|go|cargo|make|gradle|gradlew|mvn|dotnet|python3?|uv|git)$/i
const VERIFY_COMMANDS = [
  /(?:npm|yarn|pnpm|bun|make|gradle|gradlew|mvn|dotnet)(?:\.cmd)?\s+(?:(?:run|exec|x)\s+)?/.source
    + /(?:test|tests|lint|type-?check|check|verify|build)/.source,
  /(?:npm|npx|pnpm|yarn|bun|uv)\s+(?:(?:exec|run|x)\s+)?(?:vitest|jest|pytest|eslint|oxlint|tsc)/.source,
  /(?:go|cargo)\s+(?:test|vet|check|clippy|build)|python3?\s+-m\s+(?:pytest|unittest)|git\s+diff\s+--check/.source,
]
const SHELL_LITERALS = /"(?:\\.|[^"\\])*"|'[^']*'|(?:^|[^\S\r\n])#[^\r\n]*/g
const VERIFY_START = /(?:^|[;&|\n])\s*(?:(?:[\w-]+=[^\s;&|]*|env|time|command|exec|sudo)\s+)*(?:[^\s;&|]*[/\\])?/
const VERIFY_PATTERN = new RegExp(`${VERIFY_START.source}(?:${VERIFY_COMMANDS.join('|')})(?=[\\s:;&|]|$)`, 'i')
const EXPLORE_PROGRAMS = /^(?:rg|grep|find|ls|pwd|cat|head|tail|tree|dir|Get-ChildItem|Get-Content)$/i

const FILE_TOOLS = new Map([
  ['multi_edit', 'edit'], ['multiedit', 'edit'], ['replace_file_content', 'edit'], ['multi_replace_file_content', 'edit'],
  ['view_file', 'read'], ['view_file_outline', 'read'], ['grep_search', 'grep'], ['find_by_name', 'glob'],
])
const FILE_OP_TOOLS = new Set(['read', 'read_image', 'write', 'edit', 'grep', 'glob', 'str_replace_editor'])

type Workflow =
  | { kind: 'snapshot'; source: SnapshotSource; items: TaskChange[] }
  | { kind: 'create'; title: string }
  | { kind: 'update'; key: string; title?: string; status?: TaskStatus }
  | { kind: 'boundary'; title: string; status: TaskStatus; phase?: Phase }

const BOUNDARY_PHASES = new Map<string, Phase>([
  ['planning', 'plan'], ['execution', 'implement'], ['verification', 'verify'],
])

function workflowOf(name: string, args: Row | null): Workflow | undefined {
  if (name === 'todowrite' || name === 'update_plan') {
    const codex = name === 'update_plan'
    const items = snapshotOf(codex ? args?.plan : args?.todos, codex ? 'step' : 'content', true)
    if (items !== undefined) return { kind: 'snapshot', source: codex ? 'codex-plan' : 'claude-todo', items }
  } else if (name === 'taskcreate') {
    const title = textOf(args?.subject)
    if (title !== undefined) return { kind: 'create', title }
  } else if (name === 'taskupdate') {
    const key = textOf(args?.taskId)
    const title = textOf(args?.subject)
    const status = statusOf(args?.status)
    if (key !== undefined) return { kind: 'update', key, ...(title === undefined ? {} : { title }), ...(status === undefined ? {} : { status }) }
  } else if (name === 'task_boundary') {
    const title = textOf(args?.TaskName)
    const mode = textOf(args?.Mode)
    const phase = BOUNDARY_PHASES.get(mode?.toLowerCase() ?? '')
    if (title !== undefined) return {
      kind: 'boundary',
      title,
      status: statusOf(textOf(args?.TaskStatus)?.toLowerCase()) ?? 'in_progress',
      ...(phase === undefined ? {} : { phase }),
    }
  }
  return undefined
}

type EditCheckpoint = { count: number; nextEditSeq?: number }

type Pending =
  | { kind: 'workflow'; action: Workflow; point: Point }
  | { kind: 'write'; point: Point; patch: boolean }
  | { kind: 'verify'; point: Point; edits: EditCheckpoint; turn: number }

type OpenPhase = { row: PhaseSegment; point: Point; growth?: { seq: number; taskId?: string } }
type Answer = { point: Point; tokens: number; deliver: boolean }
type Failure = { kind: 'edit'; seq: number } | { kind: 'verify'; seq: number; edits: number }
type Result = { failed: boolean; text: string; background?: true; stoppedPatch?: boolean }
type Growth = Extract<TaskFlowFinding, { kind: 'context-growth' }>
type Rework = Extract<TaskFlowFinding, { kind: 'rework-loop' }>

function resultOf(message: Row, pending: Pending, stoppedPatch: boolean): Result {
  const text = resultTextsOf(message.content).at(-1) ?? ''
  const failed = message.isError === true
  if (pending.kind !== 'verify') return { text, failed, stoppedPatch }
  const markers = markersOfText(text)
  if (markers.backgroundAck === true && !failed) return { text, failed: false, background: true }
  return { text, failed: failed || outcomeOfMarkers(markers, false).status !== 'completed' }
}

const USAGE_PROMPT = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const

function countOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

class Flow {
  readonly tasks: Tasks
  readonly phases: PhaseSegment[] = []
  readonly transitions = new Map<string, PhaseTransition>()
  readonly calls = new Map<string, Pending>()
  phaseCount = 0
  phase?: OpenPhase
  answer?: Answer
  previousPrompt?: number
  contextSamples = 0
  growth?: Growth
  edits: EditCheckpoint = { count: 0 }
  verifiedEdits = this.edits
  lastVerificationResult = -1
  lastReworkEdit = 0
  turn = 0
  failure?: Failure
  reworkCycles = 0
  reworkStreak = 0
  rework?: Rework
  last: Point = { seq: 0, time: 0 }

  constructor(maxTasks: number, readonly maxPhases: number, maxFiles: number) {
    this.tasks = new Tasks(maxTasks, maxFiles)
  }

  closePhase(end: Point, lastSeq: number): void {
    const phase = this.phase
    if (phase === undefined) return
    const { row, point, growth } = phase
    row.endSeq = Math.max(row.startSeq, lastSeq)
    row.elapsedMs = Math.max(0, end.time - point.time)
    if (this.maxPhases > 0) this.phases[this.phaseCount % this.maxPhases] = row
    this.phaseCount++
    const tokens = row.contextDelta
    if (growth !== undefined && tokens !== undefined && tokens > (this.growth?.tokens ?? 0)) {
      this.growth = {
        kind: 'context-growth',
        seq: growth.seq,
        phase: row.phase,
        startSeq: row.startSeq,
        tokens,
        ...(growth.taskId === undefined ? {} : { taskId: growth.taskId }),
      }
    }
  }

  signal(phase: Phase, point: Point): void {
    const from = this.phase?.row.phase
    if (from !== phase) {
      if (from !== undefined) {
        this.closePhase(point, Math.min(this.last.seq, point.seq - 1))
        const key = `${from}:${phase}`
        const edge = this.transitions.get(key)
        if (edge === undefined) this.transitions.set(key, { from, to: phase, count: 1 })
        else edge.count++
      }
      const taskId = this.tasks.currentId()
      this.phase = {
        point,
        row: {
          phase,
          startSeq: point.seq,
          endSeq: point.seq,
          elapsedMs: 0,
          steps: 0,
          tokens: 0,
          ...(taskId === undefined ? {} : { taskId }),
        },
      }
    }
    this.charge()
  }

  charge(): void {
    const answer = this.answer
    if (answer === undefined) return
    delete this.answer
    if (this.phase === undefined) return
    const { row } = this.phase
    row.steps++
    row.tokens += answer.tokens
  }

  finishAnswer(): void {
    const answer = this.answer
    if (answer?.deliver === true) this.signal('deliver', answer.point)
    else this.charge()
  }

  assistant(point: Point, data: Row | null): void {
    const content: unknown = asPlainObject(data?.message)?.content
    if (!Array.isArray(content)) return
    const blocks: unknown[] = content
    const hasText = blocks.some((block) => {
      const row = asPlainObject(block)
      return row?.type === 'text' && textOf(row.text) !== undefined
    })
    const deliver = data?.interrupted !== true && hasText && !blocks.some(block => asPlainObject(block)?.type === 'tool-call')
    const usage = asPlainObject(data?.usage)
    let prompt: number | undefined
    for (const key of USAGE_PROMPT) {
      const count = tokenCountOf(usage?.[key])
      if (count !== null) prompt = Math.min(Number.MAX_SAFE_INTEGER, (prompt ?? 0) + count)
    }
    const output = Math.min(Number.MAX_SAFE_INTEGER, tokenCountOf(usage?.outputTokens) ?? 0)
    this.finishAnswer()
    if (prompt !== undefined) {
      const phase = this.phase
      if (phase !== undefined && this.previousPrompt !== undefined) {
        const delta = prompt - this.previousPrompt
        phase.row.contextDelta = (phase.row.contextDelta ?? 0) + delta
        if (delta > 0) {
          const taskId = this.tasks.currentId() ?? phase.row.taskId
          phase.growth = { seq: point.seq, ...(taskId === undefined ? {} : { taskId }) }
        }
      }
      this.previousPrompt = prompt
      this.contextSamples++
    }
    this.answer = { point, tokens: (prompt ?? 0) + output, deliver }
    this.tasks.tokens += this.answer.tokens
    this.tasks.steps++
  }

  nativeTask(point: Point, type: string, data: Row | null): void {
    if (type === 'todo/write') {
      const items = snapshotOf(data?.todos, 'content')
      if (items !== undefined) {
        this.tasks.snapshot(point, 'todo', items)
        this.signal('plan', point)
      }
    } else if (type === 'team/task') {
      const task = asPlainObject(data?.task)
      const key = textOf(task?.id)
      const title = textOf(task?.subject)
      const status = statusOf(task?.status)
      const team = textOf(data?.teamId)
      const owner = textOf(task?.ownerId)
      if (key !== undefined && title !== undefined && status !== undefined) {
        this.tasks.change(point, 'team', JSON.stringify([team, key]), status, title, owner === undefined || team === undefined || team === owner)
      }
    } else if (data?.operation === 'clear') {
      const key = textOf(asPlainObject(data.cleared)?.id)
      if (key !== undefined) {
        const entry = this.tasks.explicit.get(JSON.stringify(['goal', key]))
        if (entry !== undefined && !terminal(entry.row.status)) this.tasks.update(point, entry, 'cancelled')
      }
    } else {
      const goal = asPlainObject(data?.goal)
      const key = textOf(goal?.id)
      const title = textOf(goal?.objective)
      const operation = textOf(data?.operation)
      const status = statusOf(goal?.phase, GOAL_STATUSES) ?? GOAL_OPERATIONS.get(operation ?? '')
      if (key !== undefined && title !== undefined && status !== undefined) {
        this.tasks.change(point, 'goal', key, status, title)
        if (operation === 'create') this.signal('plan', point)
      }
    }
  }

  applyWorkflow(action: Workflow, point: Point, text: string): void {
    switch (action.kind) {
      case 'snapshot':
        this.tasks.snapshot(point, action.source, action.items)
        break
      case 'create': {
        const key = /^Task #(\S+) created successfully(?::|\s|$)/m.exec(text)?.[1]
        if (key !== undefined) this.tasks.change(point, 'claude-task', key, 'pending', action.title)
        break
      }
      case 'update': {
        const key = JSON.stringify(['claude-task', action.key])
        const entry = this.tasks.explicit.get(key)
        const status = action.status ?? entry?.row.status
        if (status !== undefined) this.tasks.change(point, 'claude-task', action.key, status, action.title)
        break
      }
      case 'boundary':
        this.tasks.openedBoundary(point, action.title, action.status)
        break
    }
  }

  rememberCall(id: string, pending: Pending): void {
    this.calls.set(id, pending)
    if (this.calls.size > PENDING_CALLS_MAX) {
      for (const oldest of this.calls.keys()) {
        this.calls.delete(oldest)
        break
      }
    }
  }

  call(point: Point, id: string, data: Row): void {
    const qualified = textOf(data.name)?.toLowerCase()
    if (qualified === undefined) return
    const name = qualified.endsWith('.update_plan') ? 'update_plan' : qualified
    const raw = data.arguments
    const args = commandArgsRecordOf(raw)
    const workflow = workflowOf(name, args)
    if (workflow !== undefined) {
      const phase = workflow.kind === 'boundary' ? workflow.phase : 'plan'
      if (phase !== undefined) this.signal(phase, point)
      this.rememberCall(id, { kind: 'workflow', point, action: workflow })
      return
    }
    const fileTool = FILE_TOOLS.get(name) ?? name
    const kind = FILE_OP_TOOLS.has(fileTool) ? kindOfCall(fileTool, args) : null
    if (name === 'apply_patch') {
      const patch = textOf(args?.input ?? raw)
      if (patch === undefined) return
      let writes = false
      for (const match of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) {
        const path = match[1].trim()
        if (path === '') continue
        writes = true
        this.tasks.file(path)
      }
      if (writes) this.write(point, id, true)
      return
    }
    if (kind !== null) {
      const path = pathOfArgs(fileTool, args) ?? textOf(args?.TargetFile) ?? textOf(args?.AbsolutePath)
      if (kind !== 'search' && path !== undefined) this.tasks.file(path)
      if (kind === 'write') {
        if (path !== undefined) this.write(point, id, false)
      } else {
        this.signal('explore', point)
      }
      return
    }
    const command = stringOf(args?.command)
    const tool = commandTool(name)
    const programs = command === undefined || tool === null ? [] : commandProgramsOf(tool, command)
    const verifies = VERIFY_TOOLS.has(name) || programs.some(program => VERIFY_PROGRAMS.has(program.toLowerCase()))
      || (command !== undefined && programs.some(program => VERIFY_RUNNER.test(program))
        && VERIFY_PATTERN.test(command.replace(SHELL_LITERALS, ' ')))
    if (verifies) {
      this.signal('verify', point)
      this.rememberCall(id, { kind: 'verify', point, edits: this.edits, turn: this.turn })
    } else if (programs.some(program => EXPLORE_PROGRAMS.test(program))) {
      this.signal('explore', point)
    }
  }

  write(point: Point, id: string, patch: boolean): void {
    this.signal(this.failure === undefined ? 'implement' : 'fix', point)
    this.rememberCall(id, { kind: 'write', point, patch })
  }

  result(id: string, point: Point, result: Result): void {
    const pending = this.calls.get(id)
    if (pending === undefined || result.background === true) return
    this.calls.delete(id)
    if (pending.kind === 'verify') {
      if (!result.failed && pending.edits.count > this.verifiedEdits.count) this.verifiedEdits = pending.edits
      if (pending.turn !== this.turn || pending.point.seq < this.lastVerificationResult) return
      this.lastVerificationResult = pending.point.seq
      if (result.failed) {
        this.failure = { kind: 'verify', seq: point.seq, edits: pending.edits.count }
      } else {
        if (this.failure?.kind === 'verify') delete this.failure
        this.reworkStreak = 0
      }
    } else if (pending.kind === 'workflow') {
      if (!result.failed) this.applyWorkflow(pending.action, point, result.text)
    } else if (!result.failed && (
      !pending.patch || result.stoppedPatch !== true || /^(?:[AMD] |  destination .+ was written;)/m.test(result.text)
    )) {
      this.edits.nextEditSeq = pending.point.seq
      this.edits = { count: this.edits.count + 1 }
      const failure = this.failure
      if (failure !== undefined && pending.point.seq > failure.seq) {
        if (failure.kind === 'edit') {
          if (result.stoppedPatch !== true) delete this.failure
        } else if (failure.edits > this.lastReworkEdit) {
          this.lastReworkEdit = failure.edits
          this.reworkCycles++
          this.reworkStreak++
          if (this.reworkStreak >= 2 && this.reworkStreak > (this.rework?.cycles ?? 0)) {
            this.rework = { kind: 'rework-loop', seq: pending.point.seq, cycles: this.reworkStreak }
          }
        }
      }
    } else if (this.failure?.kind !== 'verify') {
      this.failure = { kind: 'edit', seq: point.seq }
    }
  }

  newTurn(point: Point): void {
    this.finishAnswer()
    this.turn++
    delete this.failure
    this.reworkStreak = 0
    this.tasks.snapshot(point, 'todo', [])
    this.tasks.snapshot(point, 'codex-plan', [])
  }

  event(point: Point, type: string, data: Row | null): void {
    switch (type) {
      case 'assistant/message':
        this.assistant(point, data)
        break
      case 'turn/start':
        this.newTurn(point)
        break
      case 'user/message': {
        const message = asPlainObject(data?.message) ?? data
        if (asPlainObject(message?.source)?.kind === 'user') this.newTurn(point)
        break
      }
      case 'step/start':
      case 'step/end':
        this.finishAnswer()
        break
      case 'goal/change':
      case 'todo/write':
      case 'team/task':
        this.nativeTask(point, type, data)
        break
      case 'plan/mode':
        if (data?.active === true) this.signal('plan', point)
        break
      case 'tool/call':
      case 'tool/ptc-dispatch-start': {
        const id = textOf(type === 'tool/call' ? data?.callId : data?.subCallId)
        if (id !== undefined && data !== null) this.call(point, id, data)
        break
      }
      case 'tool/result': {
        const message = asPlainObject(data?.message)
        const id = textOf(asPlainObject(message?.source)?.callId) ?? textOf(message?.toolCallId)
        if (id === undefined || message === null) break
        const pending = this.calls.get(id)
        if (pending !== undefined) this.result(id, point, resultOf(message, pending, asPlainObject(data?.meta)?.stopped === true))
        break
      }
      case 'tool/ptc-dispatch': {
        const id = textOf(data?.subCallId)
        if (id === undefined || data === null) break
        if (!this.calls.has(id)) this.call(point, id, data)
        const pending = this.calls.get(id)
        if (pending !== undefined) this.result(id, point, resultOf(data, pending, asPlainObject(data.meta)?.stopped === true))
        break
      }
      case 'job/settled': {
        const id = jobCallIdOf(data ?? undefined)
        const status = data?.status
        if (id !== undefined && this.calls.get(id)?.kind === 'verify'
          && (status === 'completed' || status === 'failed' || status === 'killed')) {
          this.result(id, point, { failed: status !== 'completed' || (exitOfJobDetail(data?.detail) ?? 0) !== 0, text: '' })
        }
        break
      }
    }
  }

  report(): TaskFlowAnalysis {
    this.finishAnswer()
    this.closePhase(this.last, this.last.seq)
    const tasks = ringInOrder(this.tasks.rows, this.tasks.count).map((entry) => {
      this.tasks.meter(entry, this.last)
      return entry.row
    })
    const unverifiedChanges = this.edits.count - this.verifiedEdits.count
    const unverifiedSeq = this.verifiedEdits.nextEditSeq
    return {
      tasks,
      taskCount: this.tasks.count,
      phaseCount: this.phaseCount,
      phases: ringInOrder(this.phases, this.phaseCount),
      transitions: Array.from(this.transitions.values()),
      findings: [
        ...(this.rework === undefined ? [] : [this.rework]),
        ...(unverifiedSeq === undefined ? [] : [{ kind: 'unverified-changes' as const, seq: unverifiedSeq, changes: unverifiedChanges }]),
        ...(this.growth === undefined ? [] : [this.growth]),
      ],
      reworkCycles: this.reworkCycles,
      unverifiedChanges,
      contextSamples: this.contextSamples,
    }
  }
}

function ringInOrder<T>(rows: readonly T[], count: number): T[] {
  if (rows.length === 0) return []
  const start = count % rows.length
  return rows.slice(start).concat(rows.slice(0, start))
}

export function analyzeTaskFlow(events: readonly unknown[], options: TaskFlowOptions = {}): TaskFlowAnalysis {
  const flow = new Flow(limit(options.maxTasks, 256), limit(options.maxPhases, 256), limit(options.maxFiles, 64))
  for (const value of events) {
    try {
      const event = asPlainObject(value)
      const type = stringOf(event?.type)
      const seq = countOf(event?.seq)
      const time = countOf(event?.time ?? event?.timestamp)
      if (type === undefined || seq === undefined || time === undefined) continue
      const point = { seq, time }
      flow.event(point, type, asPlainObject(event?.data))
      flow.last = point
    } catch {
      continue
    }
  }
  return flow.report()
}
