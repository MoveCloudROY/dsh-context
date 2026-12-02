import { describe, expect, it } from 'vitest'
import { analyzeTaskFlow } from '../../src/host/analysis/taskFlow'

type Data = Record<string, unknown>
type Event = { type: string; seq: number; time: number; data: Data }

function replay() {
  const events: Event[] = []

  function emit(type: string, data: Data = {}): number {
    const seq = events.length
    events.push({ type, seq, time: seq * 10, data })
    return seq
  }

  function assistant(usage?: Data, content: unknown[] = [], extra: Data = {}): number {
    return emit('assistant/message', { turn: 1, step: events.length, message: { content }, ...extra, ...(usage ? { usage } : {}) })
  }

  function call(name: string, args: unknown = {}, id = String(events.length)): number {
    return emit('tool/call', { name, arguments: args, callId: id, turn: 1, step: events.length })
  }

  function result(id: string | number, text = '', isError = false, extra: Data = {}): number {
    return emit('tool/result', { message: { source: { callId: String(id) }, content: [{ type: 'text', text }], isError }, ...extra })
  }

  function tool(name: string, args: unknown = {}, text = '', isError = false): [number, number] {
    const start = call(name, args)
    return [start, result(start, text, isError)]
  }

  return { events, emit, assistant, call, result, tool }
}

const text = (value: string) => ({ type: 'text', text: value })

function todo(content: string, status = 'in_progress') {
  return { content, status }
}

describe('analyzeTaskFlow', () => {
  it('drops malformed events and tolerates missing observations', () => {
    const empty = {
      tasks: [], phases: [], transitions: [], findings: [], taskCount: 0, phaseCount: 0, reworkCycles: 0, unverifiedChanges: 0, contextSamples: 0,
    }
    expect(analyzeTaskFlow([])).toStrictEqual(empty)
    const log = replay()
    log.emit('unknown')
    log.emit('assistant/message', { usage: { inputTokens: 19 } })
    log.emit('tool/call', { name: 'Edit', arguments: '{' })
    log.emit('tool/result', { message: { content: [] } })
    log.emit('tool/result', { message: { toolCallId: 'unknown' } })
    log.emit('tool/ptc-dispatch')
    log.emit('tool/ptc-dispatch', { subCallId: 'unrelated', name: 'skill', arguments: { name: 'context' }, isError: false })
    log.emit('job/settled')
    log.emit('plan/mode', { active: false })
    log.emit('goal/change', { operation: 'clear' })
    log.emit('goal/change', { operation: 'create', goal: { objective: 'missing identity' } })
    log.emit('goal/change', { goal: { id: 'missing-operation', objective: 'Invalid goal' } })
    log.emit('team/task', { task: { id: '1', subject: 'bad status', status: 'unexpected' } })
    log.emit('todo/write', { todos: ['bad'] })
    log.emit('todo/write', { todos: [todo('Duplicate'), todo('Duplicate')] })
    log.emit('user/message', { source: { kind: 'goal' } })
    log.call('   ')
    log.call('constructor', { path: 'unexpected' })
    log.call('TodoWrite', { todos: null })
    log.call('TaskCreate', {})
    log.call('TaskUpdate', { status: 'completed' })
    log.call('task_boundary', { Mode: 'PLANNING' })
    log.call('apply_patch', null)
    log.call('apply_patch', 'not a patch')
    log.call('write', { file_path: '' })
    log.assistant({ inputTokens: Number.NaN }, [null, { type: 'text', text: ' ' }])
    log.assistant(undefined, [text('Partial')], { interrupted: true })
    const hostile = { get todos(): unknown { throw new Error('unreadable') } }
    expect(analyzeTaskFlow([
      undefined, null, [], {},
      { type: 'plan/mode', seq: -1, time: 1 },
      { type: 'plan/mode', seq: 1, timestamp: 3.5 },
      { type: 'job/settled', seq: 2, time: 2 },
      { type: 'todo/write', seq: 2, time: 2, data: hostile },
      ...log.events,
    ], { maxTasks: Number.NaN, maxPhases: -10, maxFiles: 999 })).toStrictEqual(empty)
  })

  it('meters native goals across pauses, blocks, edits, completion and clear', () => {
    const { events, emit, assistant, tool } = replay()
    const goal = (operation: string, phase?: string, objective = 'Ship feature') =>
      emit('goal/change', { operation, goal: { id: 'goal-1', objective, ...(phase ? { phase } : {}) } })
    const created = goal('create', 'active')
    assistant({ inputTokens: 12, outputTokens: 3, cacheReadTokens: 7, cacheWriteTokens: 8, reasoningTokens: 3 })
    tool('read', { file_path: 'src/index.ts' })
    goal('pause')
    assistant({ inputTokens: 50, outputTokens: 5 })
    goal('resume')
    assistant({ inputTokens: '12', outputTokens: 3 })
    tool('str_replace_editor', { command: 'view', path: 'src/index.ts' })
    goal('block', 'blocked')
    assistant({ inputTokens: 2 })
    goal('resume', 'active')
    goal('edit', 'active', 'Ship the feature')
    assistant({ outputTokens: 4 })
    tool('edit', { filePath: 'src/index.ts' })
    const complete = goal('complete', 'complete', 'Ship the feature')
    emit('goal/change', { operation: 'clear', cleared: { id: 'goal-1' } })
    emit('goal/change', { operation: 'clear', cleared: { id: 'unknown' } })
    const abandoned = emit('goal/change', { operation: 'create', goal: { id: 'goal-2', objective: 'Later' } })
    const clear = emit('goal/change', { operation: 'clear', cleared: { id: 'goal-2' } })

    const analysis = analyzeTaskFlow(Object.freeze(events.map(event => Object.freeze(event))))
    expect(analysis.tasks).toStrictEqual([
      {
        id: 'goal:1',
        source: 'goal',
        title: 'Ship the feature',
        status: 'completed',
        createdSeq: created,
        startSeq: created,
        endSeq: complete,
        elapsedMs: 130,
        tokens: 49,
        steps: 3,
        files: ['src/index.ts'],
      },
      {
        id: 'goal:2', source: 'goal', title: 'Later', status: 'cancelled', createdSeq: abandoned, startSeq: abandoned,
        endSeq: clear, elapsedMs: 10, tokens: 0, steps: 0, files: [],
      },
    ])
    expect(analysis.contextSamples).toBe(4)
    expect(JSON.parse(JSON.stringify(analysis))).toStrictEqual(analysis)
  })

  it('preserves full todo history across replacements and harness turn boundaries', () => {
    const { events, emit, assistant, tool } = replay()
    emit('todo/write', { todos: [todo('Build'), todo('Review', 'pending')] })
    assistant({ inputTokens: 10, outputTokens: 2 })
    tool('write', { file_path: 'build.ts' })
    emit('todo/write', { todos: [todo('Build', 'completed'), todo('Review')] })
    emit('todo/write', { todos: [todo('Review', 'bad'), todo('Introduced')] })
    assistant({ outputTokens: 5 })
    tool('read', { path: 'build.ts' })
    const turn = emit('turn/start', { turn: 2 })
    emit('todo/write', { todos: [todo('Review')] })
    assistant({ outputTokens: 3 })
    const user = emit('user/message', { message: { source: { kind: 'user' } } })
    const { tasks } = analyzeTaskFlow(events)
    expect(tasks.map(task => [task.title, task.status, task.steps, task.tokens, task.endSeq, task.files])).toEqual([
      ['Build', 'completed', 1, 12, 4, ['build.ts']],
      ['Review', 'ended', 1, 5, turn, ['build.ts']],
      ['Review', 'ended', 1, 3, user, []],
    ])
  })

  it('tracks team owner transfers, independent boards and reopen intervals', () => {
    const { events, emit, assistant, tool } = replay()
    const task = (status: string, ownerId: string, teamId = 'lead') =>
      emit('team/task', { teamId, task: { id: '1', subject: 'Review change', status, ownerId } })
    task('pending', 'lead')
    const start = task('in_progress', 'lead')
    assistant({ outputTokens: 3 })
    tool('read', { path: 'local' })
    task('in_progress', 'delegate')
    assistant({ outputTokens: 80 })
    tool('read', { path: 'delegated' })
    task('completed', 'delegate')
    task('in_progress', 'lead')
    assistant({ outputTokens: 4 })
    task('in_progress', 'other-board', 'other-board')
    const end = task('deleted', 'lead')
    assistant({ outputTokens: 5 })
    const analysis = analyzeTaskFlow(events)
    expect(analysis.tasks).toMatchObject([
      { status: 'cancelled', startSeq: start, endSeq: end, elapsedMs: 110, tokens: 7, steps: 2, files: ['local'] },
      { status: 'in_progress', elapsedMs: 20, tokens: 5, steps: 1, files: [] },
    ])
    expect(analysis.tasks[1]).not.toHaveProperty('endSeq')
  })

  it('consumes the external adapters’ V4 task tools and their outcomes', () => {
    const { events, emit, assistant, tool, call, result } = replay()
    tool('TodoWrite', JSON.stringify({ todos: [todo('Legacy todo')] }))
    assistant({ outputTokens: 2 })
    tool('TaskCreate', { subject: 'Initial title' }, 'Task #7 created successfully: Initial title')
    tool('TaskCreate', { subject: 'Unconfirmed' }, 'No assigned ID')
    tool('TaskUpdate', { taskId: 'unknown', status: 'completed' })
    tool('TaskUpdate', { taskId: 'unknown' })
    tool('TaskUpdate', { taskId: '7', subject: 'New title' })
    tool('TaskUpdate', { taskId: '7', status: 'in_progress' })
    assistant({ outputTokens: 3 })
    tool('Read', { file_path: '/project/a.ts' })
    tool('TaskUpdate', { taskId: '7', status: 'completed' }, 'tool rejected', true)
    tool('TaskUpdate', { taskId: '7', status: 'completed' })
    tool('TodoWrite', { todos: [todo('Legacy todo', 'completed')] })
    tool('update_plan', { plan: [{ step: 'Codex step', status: 'pending' }] })
    tool('functions.update_plan', { plan: [{ step: 'Codex step', status: 'in_progress' }] })
    assistant({ inputTokens: 5 })
    const patch = '*** Begin Patch\n*** Update File: old.ts\n*** Move to: new.ts\n*** End Patch'
    const patchCall = call('apply_patch', patch)
    emit('tool/result', { message: { toolCallId: String(patchCall), content: [] } })
    tool('task_boundary', { TaskName: 'Inspect logs', Mode: 'PLANNING', TaskStatus: 'Reading results' })
    tool('task_boundary', { TaskName: 'Inspect logs', Mode: 'EXECUTION' })
    assistant({ outputTokens: 6 })
    tool('view_file', JSON.stringify({ AbsolutePath: '/project/log.txt' }))
    tool('view_file_outline', { AbsolutePath: '/project/main.ts' })
    tool('replace_file_content', { TargetFile: '/project/a.ts' })
    tool('task_boundary', { TaskName: 'Check results', Mode: 'VERIFICATION' })
    tool('task_boundary', { TaskName: 'Check results', TaskStatus: 'Completed' })
    tool('task_boundary', { TaskName: 'Report' })
    const user = emit('user/message', { source: { kind: 'user' } })
    emit('subagent/catalog', { mode: 'external', childId: 'ext:codex:paseo', childCreatedAt: 1, name: 'Paseo child' })
    const dangling = call('TaskCreate', { subject: 'Still running' })
    result('unrelated', 'Task #9 created successfully')
    expect(dangling).toBeGreaterThan(user)

    const canonical = events.map(({ time, ...event }) => ({ ...event, timestamp: time }))
    const analysis = analyzeTaskFlow(canonical)
    expect(analysis).toStrictEqual(analyzeTaskFlow(events))
    expect(analysis.tasks.map(task => [task.source, task.title, task.status, task.tokens, task.files])).toEqual([
      ['claude-todo', 'Legacy todo', 'completed', 5, ['/project/a.ts']],
      ['claude-task', 'New title', 'completed', 3, ['/project/a.ts']],
      ['codex-plan', 'Codex step', 'ended', 11, ['old.ts', 'new.ts', '/project/log.txt', '/project/main.ts', '/project/a.ts']],
      ['antigravity-task', 'Inspect logs', 'ended', 6, ['/project/log.txt', '/project/main.ts', '/project/a.ts']],
      ['antigravity-task', 'Check results', 'completed', 0, []],
      ['antigravity-task', 'Report', 'in_progress', 0, []],
    ])
    expect(analysis.tasks[2].endSeq).toBe(user)
    expect(analysis.findings).toContainEqual({ kind: 'unverified-changes', seq: patchCall, changes: 2 })
  })

  it('tracks external snapshot identities and duplicate labels without merging separate tasks', () => {
    const { events, assistant, tool } = replay()
    const row = (step: string, status: string, id?: string) => ({ step, status, ...(id ? { id } : {}) })
    tool('update_plan', { plan: [row('Same step', 'in_progress'), row('Same step', 'pending'), row('Rename it', 'pending', '3')] })
    assistant({ outputTokens: 2 })
    tool('update_plan', { plan: [row('Same step', 'completed'), row('Same step', 'in_progress'), row('Renamed', 'in_progress', '3')] })
    tool('update_plan', { plan: [row('Conflicting', 'pending', '3'), row('Conflicting', 'completed', '3')] })
    assistant({ outputTokens: 5 })
    expect(analyzeTaskFlow(events).tasks).toMatchObject([
      { title: 'Same step', status: 'completed', tokens: 2, steps: 1 },
      { title: 'Same step', status: 'in_progress', tokens: 5, steps: 1 },
      { title: 'Renamed', status: 'in_progress', tokens: 5, steps: 1 },
    ])
  })

  it('infers all six phases and keeps a complete weighted transition graph through rework', () => {
    const { events, emit, assistant, tool } = replay()
    const [explore] = tool('bash', { command: 'git status && rg -n needle src' })
    const plan = emit('plan/mode', { active: true })
    const implement = tool('edit', { path: 'app.ts' })[0]
    const verify = tool('bash', { command: 'cd /tmp && pnpm test', description: 'Run tests' }, '[exit code: 1]')[0]
    const fix = tool('edit', { path: 'app.ts' })[0]
    const retry = tool('bash', { command: 'pnpm exec vitest run' }, '', true)[0]
    const secondFix = tool('edit', { path: 'app.ts' })[0]
    const recovery = tool('pwsh', { command: 'Invoke-Pester' }, '[exit code: 0]')[0]
    const delivery = assistant({ outputTokens: 16 }, [text('The fix passed.')])
    emit('step/end')
    const analysis = analyzeTaskFlow(events)
    expect(analysis.phases.map(phase => [phase.phase, phase.startSeq])).toEqual([
      ['explore', explore], ['plan', plan], ['implement', implement], ['verify', verify], ['fix', fix],
      ['verify', retry], ['fix', secondFix], ['verify', recovery], ['deliver', delivery],
    ])
    expect(analysis.phases.at(-1)).toMatchObject({ steps: 1, tokens: 16, elapsedMs: 10 })
    expect(analysis.transitions).toEqual([
      { from: 'explore', to: 'plan', count: 1 },
      { from: 'plan', to: 'implement', count: 1 },
      { from: 'implement', to: 'verify', count: 1 },
      { from: 'verify', to: 'fix', count: 2 },
      { from: 'fix', to: 'verify', count: 2 },
      { from: 'verify', to: 'deliver', count: 1 },
    ])
    expect(analysis.findings).toStrictEqual([{ kind: 'rework-loop', seq: secondFix, cycles: 2 }])
    expect(analysis.reworkCycles).toBe(2)
    expect(analysis.unverifiedChanges).toBe(0)
  })

  it('distinguishes independent repair attempts and out-of-order verification', () => {
    const { events, tool, call, result, emit } = replay()
    tool('test', {}, '', true)
    tool('write', { path: 'a' })
    tool('lint')
    tool('edit', { path: 'a' }, '', true)
    tool('edit', { path: 'a' })
    const oldTest = call('test')
    tool('typecheck', {}, '', true)
    result(oldTest, '[exit code: 0]')
    tool('read', { path: 'a' })
    tool('edit', { path: 'a' })
    tool('test')
    const unverified = tool('edit', { path: 'a' })[0]
    tool('test', {}, '', true)
    tool('edit', { path: 'a' })
    const oldTurnTest = call('test')
    emit('turn/start')
    result(oldTurnTest, '', true)
    tool('write', { path: 'a' })
    const analysis = analyzeTaskFlow(events)
    expect(analysis.findings).toEqual([{ kind: 'unverified-changes', seq: unverified, changes: 3 }])
    expect(analysis.reworkCycles).toBe(2)
    expect(analysis.phases.at(-1)).toMatchObject({ phase: 'implement' })
  })

  it('pairs PTC execution and background jobs and avoids counting an unfinished or failed write', () => {
    const { events, emit, call, result, tool } = replay()
    const dispatch = (type: string, id: string, name: string, args: Data, content: unknown[] = []) =>
      emit(type, { rootCallId: 'root', subCallId: id, name, arguments: args, content, isError: false })
    const initial = dispatch('tool/ptc-dispatch-start', 'edit', 'write', { path: 'main.ts' })
    dispatch('tool/ptc-dispatch', 'edit', 'write', { path: 'main.ts' })
    dispatch('tool/ptc-dispatch', 'verify', 'bash', { command: 'make test' }, [text('started background job verify')])
    emit('job/settled', { toolCall: { callId: 'verify' }, status: 'running' })
    emit('job/settled', { toolCall: { callId: 'verify' }, status: 'completed', detail: 'exit code: 2' })
    tool('write', { path: 'failed' }, 'denied', true)
    tool('write', { path: 'updated' })
    call('edit', { path: 'unfinished' })
    const background = call('bash', { command: 'cargo test' })
    result(background, 'started background job second')
    emit('job/settled', { toolCall: { callId: String(background) }, status: 'killed' })
    const edit = call('edit', { path: 'also unfinished' })
    emit('job/settled', { toolCall: { callId: String(edit) }, status: 'completed' })
    expect(analyzeTaskFlow(events.slice(0, background)).findings).toStrictEqual([
      { kind: 'unverified-changes', seq: initial, changes: 2 },
    ])
    expect(analyzeTaskFlow(events).reworkCycles).toBe(1)
    expect(analyzeTaskFlow(events).unverifiedChanges).toBe(2)
  })

  it('keeps edits that complete after verification began and recovers on background settlement', () => {
    const { events, emit, call, result, tool } = replay()
    emit('step/start')
    tool('edit', { path: 'initial' })
    tool('test', {}, '', true)
    tool('edit', { path: 'fix' })
    const check = call('bash', { command: 'CI=1 pnpm run check' })
    result(check, 'started background job check')
    const lateEdit = call('edit', { path: 'late' })
    result(lateEdit)
    emit('job/settled', { toolCall: { callId: String(check) }, status: 'completed' })
    const nextEdit = tool('edit', { path: 'later' })[0]
    const analysis = analyzeTaskFlow(events)
    expect(analysis.findings).toStrictEqual([{ kind: 'unverified-changes', seq: lateEdit, changes: 2 }])
    expect(analysis.phases.at(-1)).toMatchObject({ phase: 'implement', startSeq: nextEdit })
    expect(analysis.reworkCycles).toBe(1)
  })

  it('keeps edit failures active through an in-flight write and clears them on a successful retry', () => {
    const { events, call, result, tool } = replay()
    const failing = call('edit', { path: 'retry.ts' })
    const inFlight = call('write', { path: 'parallel.ts' })
    result(failing, 'denied', true)
    result(inFlight)
    const retry = tool('edit', { path: 'retry.ts' })[0]
    const next = tool('write', { path: 'new.ts' })[0]
    tool('test', {}, '', true)
    const fix = tool('edit', { path: 'new.ts' })[0]
    tool('edit', { path: 'otherwise.ts' })
    const verification = tool('test')[0]
    const final = tool('write', { path: 'final.ts' })[0]
    const analysis = analyzeTaskFlow(events)
    expect(analysis.phases.map(phase => [phase.phase, phase.startSeq])).toEqual([
      ['implement', failing], ['fix', retry], ['implement', next], ['verify', next + 2],
      ['fix', fix], ['verify', verification], ['implement', final],
    ])
    expect(analysis.findings).toEqual([{ kind: 'unverified-changes', seq: final, changes: 1 }])
  })

  it('clears only edits covered by a passing verification and never regresses on late outcomes', () => {
    const { events, call, result, tool } = replay()
    const first = tool('write', { path: 'first.ts' })[0]
    const older = call('test')
    expect(analyzeTaskFlow(events).unverifiedChanges).toBe(1)
    const second = tool('edit', { path: 'second.ts' })[0]
    tool('test', {}, '', true)
    expect(analyzeTaskFlow(events).findings).toEqual([{ kind: 'unverified-changes', seq: first, changes: 2 }])
    result(older)
    expect(analyzeTaskFlow(events).findings).toEqual([{ kind: 'unverified-changes', seq: second, changes: 1 }])
    const slow = call('test')
    tool('edit', { path: 'third.ts' })
    tool('test')
    const fourth = tool('edit', { path: 'fourth.ts' })[0]
    result(slow)
    expect(analyzeTaskFlow(events).findings).toEqual([{ kind: 'unverified-changes', seq: fourth, changes: 1 }])
  })

  it('recognizes partial native patches and ignores empty patches and shell mentions of tests', () => {
    const { events, emit, call, result, tool } = replay()
    emit('todo/write', { todos: [todo('Patch files')] })
    const input = '*** Begin Patch\n*** Add File: first\n*** Delete File: second\n*** Add File:   \n*** End Patch'
    const skipped = call('apply_patch', { input })
    result(skipped, 'Patch stopped after 0 of 2 operations.', false, { meta: { stopped: true } })
    const partlyApplied = call('apply_patch', { input })
    result(partlyApplied, 'Patch stopped after 1 of 2 operations.\nCompleted:\nA first', false, { meta: { stopped: true } })
    tool('bash', { command: 'echo "pnpm test"' })
    tool('bash', { command: 'npm install && echo "npm test"' })
    tool('bash', { command: 'npm install && echo npm test' })
    tool('bash', { command: 'echo "pnpm test" # tests pending' })
    const analysis = analyzeTaskFlow(events)
    expect(analysis.findings).toEqual([{ kind: 'unverified-changes', seq: partlyApplied, changes: 1 }])
    expect(analysis.tasks[0].files).toEqual(['first', 'second'])
    expect(analysis.phases.map(phase => phase.phase)).toEqual(['plan', 'implement', 'fix'])
  })

  it('attributes the largest net prompt increase to the work and task between samples', () => {
    const { events, emit, assistant, tool } = replay()
    assistant({ inputTokens: 100 })
    emit('todo/write', { todos: [todo('Find the context source')] })
    assistant({ inputTokens: 110 })
    const [seq] = tool('read', { path: 'large.txt' })
    const growthPoint = assistant({ inputTokens: 200, cacheReadTokens: 50, cacheWriteTokens: 20, outputTokens: 4 })
    emit('context/compact')
    assistant({ inputTokens: 150 })
    tool('test')
    assistant({ inputTokens: 170 }, [text('Done')])
    emit('step/end')
    const report = analyzeTaskFlow(events, { maxPhases: 2 })
    expect(report.contextSamples).toBe(5)
    expect(report.phases.map(phase => [phase.phase, phase.contextDelta])).toEqual([['verify', 20], ['deliver', undefined]])
    expect(report.findings).toStrictEqual([
      { kind: 'context-growth', phase: 'explore', startSeq: seq, seq: growthPoint, taskId: 'todo:1', tokens: 40 },
    ])
    const noTask = replay()
    noTask.tool('read', { path: 'x' })
    noTask.assistant({ inputTokens: 20 })
    const next = noTask.assistant({ inputTokens: 30 })
    expect(analyzeTaskFlow(noTask.events).findings).toStrictEqual([
      { kind: 'context-growth', phase: 'explore', startSeq: 0, seq: next, tokens: 10 },
    ])
  })

  it('meters the full stream while capping task, file and segment details', () => {
    const { events, emit, assistant, tool } = replay()
    const length = 600
    for (let index = 0; index < length; index++) {
      emit('todo/write', { todos: [todo(`Change ${index}`)] })
      assistant({ inputTokens: 20, outputTokens: 5 }, [text('Working'), { type: 'tool-call' }])
      tool('read', { path: 'shared' })
      tool('grep', { pattern: 'placeholder' })
      tool('edit', { path: `file-${index}` })
      tool('edit', { path: `extra-${index}` })
      tool('read')
    }
    const limited = analyzeTaskFlow(events, { maxTasks: 2, maxPhases: 3, maxFiles: 1 })
    expect(limited.taskCount).toBe(600)
    expect(limited.tasks).toMatchObject([
      { title: 'Change 598', files: ['shared'], filesTruncated: true, steps: 1, tokens: 25 },
      { title: 'Change 599', files: ['shared'], filesTruncated: true, steps: 1, tokens: 25 },
    ])
    expect(limited.phaseCount).toBe(2400)
    expect(limited.phases.map(phase => phase.phase)).toEqual(['explore', 'implement', 'explore'])
    expect(limited.transitions).toEqual([
      { from: 'plan', to: 'explore', count: length },
      { from: 'explore', to: 'implement', count: length },
      { from: 'implement', to: 'explore', count: length },
      { from: 'explore', to: 'plan', count: length - 1 },
    ])
    expect(limited.findings).toStrictEqual([{ kind: 'unverified-changes', seq: 6, changes: length * 2 }])
    expect(analyzeTaskFlow(events, { maxTasks: 0, maxPhases: 0, maxFiles: 0 })).toMatchObject({
      tasks: [], phases: [], taskCount: length, phaseCount: length * 4, unverifiedChanges: length * 2,
    })
  })

  it('prunes oldest explicit tasks and pending calls while preserving recent correlations', () => {
    const { events, emit, call, result, tool } = replay()
    const expiredTask = tool('TaskCreate', { subject: 'Old task' }, 'Task #old created successfully')[0]
    tool('TaskUpdate', { taskId: 'old', status: 'in_progress' })
    const expiredCall = call('edit', { path: 'old.ts' })
    for (let index = 0; index < 512; index++) {
      emit('team/task', { task: { id: String(index), subject: `Task ${index}`, status: 'pending' } })
      call('test')
    }
    result(expiredCall)
    tool('TaskUpdate', { taskId: 'old', subject: 'Late rename' }, '', true)
    tool('TaskUpdate', { taskId: 'old', status: 'completed' })
    const recent = tool('write', { path: 'recent.ts' })[0]
    expect(expiredTask).toBe(0)
    const analysis = analyzeTaskFlow(events, { maxTasks: 2 })
    expect(analysis.taskCount).toBe(513)
    expect(analysis.tasks.map(task => task.title)).toEqual(['Task 510', 'Task 511'])
    expect(analysis.phases.at(-1)).not.toHaveProperty('taskId')
    expect(analysis.findings).toEqual([{ kind: 'unverified-changes', seq: recent, changes: 1 }])
  })
})
