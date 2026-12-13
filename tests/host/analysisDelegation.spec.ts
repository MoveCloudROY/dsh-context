import { describe, expect, it } from 'vitest'
import { analyzeDelegation } from '../../src/host/analysis/delegation'

const text = (value: string) => [{ type: 'text', text: value }]

const event = (type: string, time: number, data: Record<string, unknown> = {}) => ({ type, time, data })
const trace = (...events: ReturnType<typeof event>[]) => events.map((row, seq) => ({ ...row, seq }))

function call(time: number, id: string, name: string, args: Record<string, unknown> = {}) {
  return event('tool/call', time, { callId: id, name, arguments: JSON.stringify(args) })
}

function reply(time: number, id: string, value = '', error = false) {
  return event('tool/result', time, { message: { toolCallId: id, content: text(value), ...(error ? { isError: true } : {}) } })
}

function catalog(time: number, childId: string, name = childId, mode = 'continuable') {
  return event('subagent/catalog', time, { version: 99, childId, childCreatedAt: time, mode, label: name, name })
}

function assistant(time: number, value: string, usage?: Record<string, unknown>) {
  return event('assistant/message', time, {
    message: { content: text(value) },
    ...(usage === undefined ? {} : { usage }),
  })
}

function relay(time: number, id: string, message: string) {
  return event('user/message', time, { source: { kind: 'agent-message', senderSessionId: id }, content: text(`Agent ${id} sent a message: ${message}`) })
}

function settled(time: number, id: string, message: string, stopReason = 'completed') {
  const summary = `Background subagent ${id} finished.`
  return event('user/message', time, {
    source: { kind: 'subagent-settled', senderSessionId: id, summary, stopReason },
    content: text(`${summary}\n${message}`),
  })
}

function childEnd(time: number, kind = 'completed') {
  return event('turn/end', time, { reason: { kind } })
}

function teamTask(time: number, id: string, status: string, ownerId?: string) {
  return event('team/task', time, {
    teamId: 'lead',
    task: { id, status, description: 'Build the feature', ownerName: 'builder', ...(ownerId === undefined ? {} : { ownerId }) },
  })
}

function paseoMessage(time: number, id: string, value: string, status?: string) {
  const kind = status === undefined ? 'kind="agent-message"' : `kind="agent-notification" event="${status}"`
  return event('developer/message', time, {
    message: { content: text(`<paseo-system version="1" ${kind} source-agent-id="${id}" message-id="m">\n${value}\n</paseo-system>`) },
  })
}

function assertJson(value: ReturnType<typeof analyzeDelegation>): void {
  expect(JSON.parse(JSON.stringify(value))).toStrictEqual(value)
}

describe('analyzeDelegation', () => {
  it('is total on empty, unknown, and malformed events and skips inherited dispatches', () => {
    const hostile = { get data() { throw new Error('unreadable row') } }
    const events = [
      ...trace(catalog(0, 'inherited'), assistant(1, 'I verified it'),
        event('subagent/catalog', 2, { childCreatedAt: 2, mode: 'one-shot' }),
        event('subagent/catalog', 3, { childId: 'missing-time', mode: 'unknown' }),
        event('subagent/catalog', 4, { childId: 'missing-mode', childCreatedAt: 4 }),
        event('subagent/catalog', 5, { childId: 'bad-mode', childCreatedAt: 5, mode: 'unknown-mode' }),
        event('subagent/catalog', 6, { childId: 'missing-label', childCreatedAt: 6, mode: 'continuable' }),
        event('team/member', 7, { member: {} }), event('team/member', 8, { teamId: 'lead', member: { id: 'lead', phase: 'active' } }),
        event('team/task', 9, { task: {} }), teamTask(10, 'unassigned', 'pending'), teamTask(11, 'leader', 'in_progress', 'lead'),
        event('team/message/queued', 12, { message: { senderId: 'one' } }),
        event('team/message/queued', 13, { message: { targetId: 'one' } }),
        event('tool/call', 14, { name: 'Agent' }), event('tool/call', 15, { callId: 'missing-name' }),
        event('tool/result', 16, { isError: true }), reply(17, 'missing-call'), event('unknown', 18)),
      hostile, null, 'event', [], { type: 'tool/call', seq: 50, time: 50, data: [] },
      { type: '', seq: 51, time: 51, data: {} }, { type: 'future', seq: 52, time: Number.NaN, data: {} },
      { type: 'future', seq: -1, time: 53, data: {} }, { type: 'future', seq: 0.5, time: 53, data: {} },
    ]
    const empty = {
      branches: [], branchCount: 0, peakConcurrency: 0, concurrency: [], serialWaitMs: 0, overlapRate: 0,
      reviewLoops: [], reviewLoopCount: 0, completedReviewLoopCount: 0, findings: [], findingCount: 0,
    }
    expect(analyzeDelegation([])).toStrictEqual(empty)
    expect(analyzeDelegation(events, { inheritedEventCount: 2 })).toStrictEqual(empty)
  })

  it('merges the native launch, catalog, and roster and measures the full child read scope and two review rounds', () => {
    const parent = trace(
      catalog(0, 'inherited'),
      call(1, 'read', 'read', { path: './src/a.ts' }), reply(2, 'read', 'file'),
      call(10, 'launch', 'subagent', { prompt: 'Review the implementation', description: 'Review implementation', name: 'reviewer' }),
      catalog(11, 'worker', 'reviewer'),
      reply(12, 'launch', 'started subagent reviewer'),
      event('team/member', 13, { teamId: 'lead', member: { id: 'worker', name: 'reviewer', phase: 'active' } }),
      call(15, 'wait', 'wait_agent'), call(16, 'work', 'bash', { command: 'pwd' }), reply(19, 'work', '/repo'), reply(30, 'wait'),
      relay(30, 'worker', 'One issue'),
      settled(31, 'worker', 'It sent you a message just before finishing, so its closing message is omitted.'),
      assistant(33, 'I reviewed the result'),
      call(35, 'fix', 'send_message', { agent: 'reviewer', message: 'Fix the first issue.' }), reply(36, 'fix', 'message delivered'),
      relay(50, 'worker', 'First patch ready'), settled(51, 'worker', 'Its closing message:\nFirst patch ready'),
      assistant(55, 'I verified the patch'),
      call(55, 'next-fix', 'send_message', { agent_id: 'worker', message: 'Address the follow-up.' }),
      settled(60, 'worker', 'Its closing message:\nSecond patch ready'), assistant(62, 'I rechecked the patch'),
    )
    const child = trace(
      call(0, 'inherited-read', 'read', { path: 'never-counted' }), reply(0, 'inherited-read'),
      assistant(8, 'Inherited output', { totalTokens: 9999 }),
      event('user/message', 10, { content: text('Brief from child') }),
      call(14, 'read-a', 'read', { path: 'src/a.ts' }), reply(15, 'read-a'),
      call(16, 'read-a-again', 'read', { filePath: './src/a.ts' }), reply(17, 'read-a-again'),
      call(18, 'missing-file', 'read', { path: 'missing' }), reply(19, 'missing-file', 'not found', true),
      call(20, 'b', 'str_replace_editor', { command: 'view', path: 'src/b.ts' }), reply(21, 'b'),
      assistant(27, 'One issue', { inputTokens: 100, cacheReadTokens: 30, cacheWriteTokens: 5, outputTokens: 10, reasoningTokens: 4 }),
      childEnd(29),
      assistant(49, 'First patch', { totalTokens: 90, inputTokens: 10, outputTokens: 8 }), childEnd(50),
      call(56, 'c', 'read_image', { path: 'img.png' }), reply(57, 'c'),
      assistant(58, 'Second patch', { totalTokens: -1, inputTokens: -7, outputTokens: 20 }), childEnd(59),
    )
    const result = analyzeDelegation(Object.freeze(parent), {
      inheritedEventCount: 3,
      children: new Map([['worker', { events: Object.freeze(child), inheritedEventCount: 2 }]]),
    })
    expect(result).toMatchObject({ branchCount: 1, peakConcurrency: 1, serialWaitMs: 12, overlapRate: 0, reviewLoopCount: 2, completedReviewLoopCount: 2, findings: [] })
    expect(result.branches).toEqual([{
      childId: 'worker', callId: 'launch', label: 'Review implementation', source: 'dsh', harness: 'dsh',
      dispatchSeq: 3, dispatchedAt: 10, status: 'completed', returnSeq: 12, finishedAt: 31, durationMs: 21,
      childTokens: 145, briefTokens: 11, outputTokens: 7, briefToOutputRatio: 11 / 7,
      childFilesRead: 3, repeatedFilesRead: 1, repeatedExplorationRate: 1 / 3,
    }])
    expect(result.reviewLoops).toEqual([
      { childId: 'worker', dispatchSeq: 3, reviewSeq: 13, fixSeq: 14, returnSeq: 17, recheckSeq: 18, fixMs: 16, marginalMs: 20, marginalTokens: 90 },
      { childId: 'worker', dispatchSeq: 3, reviewSeq: 18, fixSeq: 19, returnSeq: 20, recheckSeq: 21, fixMs: 5, marginalMs: 7, marginalTokens: 20 },
    ])
    expect(result.concurrency).toEqual([
      { time: 10, active: 1 }, { time: 31, active: 0 }, { time: 35, active: 1 }, { time: 51, active: 0 },
      { time: 55, active: 1 }, { time: 60, active: 0 },
    ])
    assertJson(result)
  })

  it('uses positive-width concurrency, collapses simultaneous boundaries, and bills only serial blocking', () => {
    const result = analyzeDelegation(trace(
      call(10, 'one', 'Agent', { prompt: 'Review A' }),
      call(20, 'two', 'Task', { description: 'Check B', prompt: 'Fix B' }),
      call(25, 'management', 'Task', { taskId: '1', status: 'completed' }),
      reply(26, 'management'),
      reply(40, 'one', 'Found it.\nagentId: a1\n<usage>\ntotal_tokens: 2500\ntool_uses: 4\n</usage>'),
      reply(50, 'two'),
      call(50, 'three', 'Agent', { run_in_background: true }),
      reply(51, 'three', 'Async agent launched successfully.\nagentId: a3'),
      event('developer/message', 70, { message: { content: text('<task-notification><task-id>a3</task-id><status>completed</status><result>Done.</result></task-notification>') } }),
      call(70, 'four', 'Agent', { prompt: 'Another task' }), reply(70, 'four', 'rejected', true),
    ))
    expect(result).toMatchObject({ branchCount: 4, peakConcurrency: 2, serialWaitMs: 20, overlapRate: 20 / 60, reviewLoopCount: 0 })
    expect(result.concurrency).toEqual([
      { time: 10, active: 1 }, { time: 20, active: 2 }, { time: 40, active: 1 }, { time: 70, active: 0 },
    ])
    expect(result.branches).toMatchObject([
      { childId: 'ext:claude:a1', outputTokens: 7, childTokens: 2500, finishedAt: 40, status: 'completed' },
      { label: 'Check B', outputTokens: 0, durationMs: 30, status: 'completed' },
      { childId: 'ext:claude:a3', outputTokens: 6, returnSeq: 8, finishedAt: 70, status: 'completed' },
      { callId: 'four', status: 'failed', durationMs: 0 },
    ])
    expect(result.findings).toEqual([
      { kind: 'high-cost-low-output', dispatchSeq: 0, childId: 'ext:claude:a1' },
      { kind: 'empty-output', dispatchSeq: 1 },
      { kind: 'failed', dispatchSeq: 9 },
    ])
    assertJson(result)
  })

  it('uses Antigravity launch time for invoke and swarm and merges normalized catalog rows by identity', () => {
    const result = analyzeDelegation(trace(
      call(10, 'invoke', 'invoke_subagent', { Role: 'Reviewer', Prompt: 'Review the code' }),
      call(12, 'swarm', 'swarm', { Task: 'Check other modules' }),
      reply(20, 'invoke', 'Created At: yesterday\nCompleted At: today\nCreated the following subagent:\n{\n "conversationId": "reviewer"\n}\n'),
      catalog(20, 'ext:antigravity:reviewer', 'Reviewer', 'external'),
      reply(22, 'swarm', JSON.stringify({ agents: [null, {}, { conversationId: '../unsafe' }, { conversationId: 'unit' }, { conversationId: 'unit' }, { conversationId: 'integration' }] })),
      catalog(22, 'ext:antigravity:unit', 'Unit', 'external'),
      catalog(22, 'ext:antigravity:integration', 'Integration', 'external'),
      call(29, 'broken', 'invoke_subagent', { prompt: 'Check errors' }), reply(31, 'broken', 'unavailable', true),
      call(34, 'ongoing', 'swarm'),
    ), {
      children: {
        'ext:antigravity:reviewer': trace(assistant(25, 'Report', { outputTokens: 50 })),
        'ext:antigravity:unit': trace(assistant(27, 'Unit report'), childEnd(28)),
        'ext:antigravity:integration': trace(assistant(23, 'Partial'), childEnd(29, 'error')),
      },
    })
    expect(result).toMatchObject({ branchCount: 5, peakConcurrency: 3, serialWaitMs: 0, overlapRate: 16 / 19 })
    expect(result.branches).toMatchObject([
      { childId: 'ext:antigravity:reviewer', source: 'antigravity', harness: 'antigravity', dispatchSeq: 0, dispatchedAt: 10, status: 'pending', childTokens: 50 },
      { childId: 'ext:antigravity:unit', source: 'antigravity', dispatchSeq: 1, dispatchedAt: 12, status: 'completed', durationMs: 16 },
      { childId: 'ext:antigravity:integration', source: 'antigravity', dispatchSeq: 1, dispatchedAt: 12, status: 'failed', finishedAt: 29 },
      { callId: 'broken', status: 'failed' },
      { callId: 'ongoing', status: 'pending' },
    ])
    expect(result.branches[1]).not.toHaveProperty('returnSeq')
    expect(result.branches[1]).not.toHaveProperty('repeatedExplorationRate')
    assertJson(result)
  })

  it.each(['', 'lab'])('uses Paseo topology, waits, notifications and review sends on host %s', (hostId) => {
    const worker = `ext:claude${hostId === '' ? '' : '@' + hostId}:claude-worker`
    const other = `ext:paseo${hostId === '' ? '' : '@' + hostId}:paseo-other`
    const raw = 'Chunk ID: a\nWall time: 0.2 seconds\nProcess exited with code 0\nFinal output:\n'
    const result = analyzeDelegation(trace(
      call(1, 'read', 'bash', { command: 'sed -n "1,12p" ./shared.ts' }), reply(2, 'read'),
      call(5, 'launch', 'exec_command', { cmd: 'cd "/project" && command /bin/paseo run --no-wait --json --provider=claude --title "Patch reviewer" -- "Review the changes"' }),
      reply(10, 'launch', raw + '{"agentId":"paseo-worker","status":"running"}\n[exit code: 0]'),
      paseoMessage(30, 'paseo-worker', 'A &lt; B &amp; C'),
      paseoMessage(31, 'paseo-worker', 'Finished', 'finished'),
      call(33, 'review', 'bash', { command: 'git diff' }), reply(34, 'review', 'diff'),
      call(35, 'fix', 'Bash', { command: 'paseo send --json paseo-w --prompt="Fix the failed check" | cat' }),
      reply(60, 'fix', '{"agentId":"paseo-worker","status":"completed","message":"Agent completed processing the message"}'),
      call(62, 'check', 'review'), reply(63, 'check'),
      call(65, 'other', 'bash', { command: 'paseo run --json "Compare files"' }),
      reply(87, 'other', '{"agentId":"paseo-other","status":"completed","title":"Compare files"}'),
      call(90, 'echo', 'bash', { command: 'echo "paseo run x"' }), reply(91, 'echo'),
      call(92, 'bad-run', 'bash', { command: 'paseo run # invalid' }), reply(93, 'bad-run'),
      event('subagent/catalog', 7, { childId: worker, childCreatedAt: 6, dispatchedAt: 7, mode: 'external', label: 'Patch reviewer' }),
      event('subagent/catalog', 67, { childId: other, childCreatedAt: 66, dispatchedAt: 67, mode: 'external', label: 'Compare files' }),
    ), {
      ...(hostId === '' ? {} : { hostId }),
      children: {
        [worker]: trace(
          call(12, 'read', 'bash', { command: 'head -n 2 shared.ts' }), reply(13, 'read'),
          assistant(28, 'A < B & C', { totalTokens: 150 }), childEnd(29),
          assistant(58, 'Patch applied', { totalTokens: 200 }), childEnd(59),
        ),
      },
    })
    expect(result).toMatchObject({ branchCount: 2, peakConcurrency: 1, serialWaitMs: 47, overlapRate: 0, reviewLoopCount: 1, completedReviewLoopCount: 1 })
    expect(result.branches).toMatchObject([
      { childId: worker, source: 'paseo', harness: 'claude', dispatchSeq: 2, dispatchedAt: 5, finishedAt: 31, status: 'completed', outputTokens: 7, childFilesRead: 1, repeatedFilesRead: 1, repeatedExplorationRate: 1 },
      { childId: other, source: 'paseo', dispatchSeq: 12, status: 'completed', durationMs: 22 },
    ])
    expect(result.branches[1]).not.toHaveProperty('outputTokens')
    expect(result.branches[1]).not.toHaveProperty('harness')
    expect(result.reviewLoops).toEqual([
      { childId: worker, dispatchSeq: 2, reviewSeq: 7, fixSeq: 8, returnSeq: 9, recheckSeq: 11, fixMs: 25, marginalMs: 28, marginalTokens: 200 },
    ])
    assertJson(result)
  })

  it('parses quoted multiline Paseo chains and joins each launch to its child', () => {
    const result = analyzeDelegation(trace(
      call(10, 'chain', 'bash', { command: [
        'cd "/project" && echo "skip; paseo run fake" && paseo run --title ' + '\\',
        '  "m1a-claude-adapter" "Review A; continue && verify" 2>&1 & ',
        'paseo run --title="Worker B" "Review B" ; ',
        'paseo run --title ' + '\\\r\n' + " 'Waiting C' 'Review C' && echo done # ; paseo run fake",
      ].join('\n') }),
      reply(20, 'chain', [
        'Created At: 2026-11-24T19:44:50Z',
        'Completed At: 2026-11-24T19:44:53Z',
        'Command exited with code 0.',
        '',
        'Command output:',
        '{"other":"shell output"}',
        '{',
        '  "agentId": "ext:paseo:worker-b",',
        '  "status": "completed",',
        '  "title": "Worker B"',
        '}',
        '{"agentId":"paseo-a","status":"running","title":"m1a-claude-adapter"}[exit code: 0]',
      ].join('\n')),
      paseoMessage(25, 'paseo-a', 'Review result'),
      paseoMessage(26, 'paseo-a', 'Completed', 'finished'),
      call(30, 'pending', 'bash', { command: 'paseo run --title "Pending D" "Review D"' }),
      call(31, 'repeat', 'bash', { command: 'paseo run --title "Worker B" "Review again"' }),
      reply(32, 'repeat', '{"agentId":"\\"ext:paseo:worker-b\\"","status":"completed"}'),
      event('subagent/catalog', 11, { childId: 'ext:claude:worker-a', childCreatedAt: 11, dispatchedAt: 11, mode: 'external', label: '"m1a-claude-adapter"' }),
      event('subagent/catalog', 12, { childId: '"ext:paseo:worker-b"', childCreatedAt: 12, dispatchedAt: 12, mode: 'external', label: 'Different title' }),
      event('subagent/catalog', 23, { childId: 'ext:codex:worker-c', childCreatedAt: 23, dispatchedAt: 23, mode: 'external', label: 'Waiting C' }),
      event('subagent/catalog', 31, { childId: 'ext:codex:worker-d', childCreatedAt: 31, dispatchedAt: 31, mode: 'external', label: 'Pending D' }),
    ))
    expect(result.branchCount).toBe(4)
    expect(result.branches).toMatchObject([
      { childId: 'ext:claude:worker-a', label: 'm1a-claude-adapter', callId: 'chain', status: 'completed', finishedAt: 26 },
      { childId: 'ext:paseo:worker-b', label: 'Worker B', callId: 'chain', status: 'completed', finishedAt: 20 },
      { childId: 'ext:codex:worker-c', label: 'Waiting C', callId: 'chain', status: 'pending' },
      { childId: 'ext:codex:worker-d', label: 'Pending D', callId: 'pending', status: 'pending' },
    ])
  })

  it('keeps separate children when the same Paseo title is reused after a delayed catalog', () => {
    const result = analyzeDelegation(trace(
      call(10, 'first', 'bash', { command: 'paseo run --no-wait --title "Reviewer" "Review the first patch"' }),
      reply(11, 'first', 'started background job first'),
      call(20, 'second', 'bash', { command: 'paseo run --no-wait --title "Reviewer" "Review the second patch"' }),
      reply(21, 'second', 'started background job second'),
      event('subagent/catalog', 12, { childId: 'ext:codex:one', childCreatedAt: 12, dispatchedAt: 12, mode: 'external', label: 'Reviewer' }),
      event('subagent/catalog', 22, { childId: 'ext:codex:two', childCreatedAt: 22, dispatchedAt: 22, mode: 'external', label: 'Reviewer' }),
    ))
    expect(result.branches).toMatchObject([
      { childId: 'ext:codex:one', callId: 'first' },
      { childId: 'ext:codex:two', callId: 'second' },
    ])
  })

  it('attributes chained Paseo sends and launches to their own replies', () => {
    const result = analyzeDelegation(trace(
      call(1, 'start', 'bash', { command: 'paseo run "Review changes"' }),
      reply(2, 'start', '{"agentId":"reviewer","status":"completed"}'),
      assistant(3, 'I reviewed the result'),
      call(4, 'chain', 'bash', { command: 'paseo send reviewer "Fix the first issue" && paseo run --title "Builder" "Build the change"' }),
      reply(8, 'chain', '{"agentId":"reviewer","status":"completed"}\n{"agentId":"builder","status":"completed","title":"Builder"}'),
      assistant(9, 'I verified the result'),
    ))
    expect(result.branches).toMatchObject([
      { childId: 'ext:paseo:reviewer', status: 'completed', finishedAt: 2 },
      { childId: 'ext:paseo:builder', status: 'completed', finishedAt: 8 },
    ])
    expect(result.reviewLoops).toEqual([
      { childId: 'ext:paseo:reviewer', dispatchSeq: 0, reviewSeq: 2, fixSeq: 3, returnSeq: 4, fixMs: 4, recheckSeq: 5, marginalMs: 5 },
    ])
  })

  it('uses legacy team lifecycle, task ownership, and mailbox evidence without fabricating output', () => {
    const result = analyzeDelegation(trace(
      event('team/member', 10, { teamId: 'lead', member: { id: 'worker', name: 'builder', phase: 'provisioning' } }),
      event('team/member', 11, { teamId: 'lead', member: { id: 'worker', name: 'builder', phase: 'active' } }),
      teamTask(12, 'one', 'in_progress', 'worker'),
      teamTask(13, 'two', 'in_progress', 'another'),
      teamTask(14, 'two', 'completed'),
      teamTask(15, 'two', 'completed', 'another'),
      teamTask(16, 'one', 'completed', 'worker'),
      event('team/message/queued', 15, { teamId: 'lead', message: { senderId: 'worker', targetId: 'lead', content: text('Built it') } }),
      assistant(17, 'I reviewed the code'),
      event('team/message/queued', 18, { teamId: 'lead', message: { senderId: 'lead', targetId: 'worker', content: text('Correct that issue') } }),
      event('user/message', 20, { source: { kind: 'team-message', senderId: 'worker' }, content: text('Team message m from builder: fixed') }),
      assistant(21, 'I verified again'),
      event('team/member', 22, { teamId: 'lead', member: { id: 'unavailable', phase: 'failed' } }),
    ))
    expect(result.branches).toMatchObject([
      { childId: 'worker', status: 'completed', outputTokens: 6, briefTokens: 9, returnSeq: 6 },
      { childId: 'another', status: 'completed', finishedAt: 14 },
      { childId: 'unavailable', status: 'failed', durationMs: 0 },
    ])
    expect(result.branches[1]).not.toHaveProperty('outputTokens')
    expect(result.reviewLoops).toEqual([
      { childId: 'worker', dispatchSeq: 1, reviewSeq: 8, fixSeq: 9, returnSeq: 10, recheckSeq: 11, marginalMs: 3 },
    ])
    expect(result.findings).toEqual([{ kind: 'failed', dispatchSeq: 12, childId: 'unavailable' }])
    assertJson(result)
  })

  it('retains a late concurrency peak and exact totals beyond the output bounds', () => {
    const rows = []
    for (let i = 0; i < 300; i++) {
      rows.push(catalog(i * 5, `child-${i}`), settled(i * 5 + 1, `child-${i}`, 'It left no closing message.'))
    }
    rows.push(catalog(1501, 'loop'))
    for (let i = 0; i < 130; i++) {
      const time = 1503 + i * 4
      rows.push(relay(time, 'loop', 'Done'), assistant(time + 1, 'I reviewed it'), call(time + 2, `fix-${i}`, 'send_message', { agent: 'loop', message: 'Fix it' }))
    }
    rows.push(relay(2024, 'loop', 'Done'), assistant(2025, 'I rechecked it'))
    rows.push(catalog(2026, 'separate'), settled(2027, 'separate', 'Done'))
    for (const name of ['late-a', 'late-b', 'late-c']) rows.push(catalog(2030, name), settled(2040, name, 'Its closing message: Complete'))
    const result = analyzeDelegation(trace(...rows))
    expect(result).toMatchObject({ branchCount: 305, peakConcurrency: 3, reviewLoopCount: 130, completedReviewLoopCount: 130, findingCount: 300 })
    expect(result.branches).toHaveLength(256)
    expect(result.findings).toHaveLength(64)
    expect(result.reviewLoops).toHaveLength(128)
    expect(result.concurrency.length).toBeLessThanOrEqual(256)
    expect(result.concurrency).toContainEqual({ time: 2030, active: 3 })
    expect(result.concurrency.at(-1)).toEqual({ time: 2040, active: 0 })
    assertJson(result)
  })
  it('uses older background jobs and settlement notices while keeping unresolved identities separate', () => {
    const oldNotice = (time: number, id: string, summary: string, closing: string) => event('user/message', time, {
      source: { kind: 'subagent-settled', senderSessionId: id, ...(summary === '' ? {} : { summary }) },
      content: text(summary + closing),
    })
    const result = analyzeDelegation(trace(
      call(1, 'legacy', 'subagent_fork', { prompt: 'Old background run' }),
      reply(2, 'legacy', 'started background subagent job legacy-job'),
      event('job/settled', 3, { kind: 'subagent', jobId: 'legacy-job', status: 'failed', finishedAt: 4 }),
      call(5, 'job-call', 'subagent_codex'), reply(6, 'job-call', 'started subagent background'),
      event('job/settled', 7, { kind: 'subagent', toolCall: { callId: 'job-call' }, status: 'completed' }),
      event('job/settled', 8, { kind: 'subagent' }), event('job/settled', 9, { kind: 'bash', jobId: 'unrelated' }),
      event('subagent/catalog', 10, { childId: 'unlabeled', childCreatedAt: 10, mode: 'unknown' }),
      oldNotice(11, 'unlabeled', 'Background subagent failed before it finished.', ''),
      catalog(12, 'structured-a'), oldNotice(13, 'structured-a', '', 'It left no closing message.\nStructured result: {"answer":true}'),
      catalog(14, 'structured-b'), oldNotice(15, 'structured-b', 'Finished.', 'It sent you a message just before finishing.\nStructured result: {"ok":true}'),
      catalog(16, 'structured-c'), oldNotice(17, 'structured-c', 'Finished.', 'It sent you a message just before finishing.'),
      event('user/message', 18, { source: { kind: 'agent-message' }, content: 'No sender' }),
      event('user/message', 19, { source: { kind: 'user' }, content: [{ type: 'image' }, { type: 'text', text: 0 }] }),
      event('user/message', 20, { source: { kind: 'user' } }),
      catalog(21, 'late'), oldNotice(120_022, 'late', '', 'A small return'),
      call(120_023, 'same-a', 'subagent'), catalog(120_024, 'same', 'duplicate'),
      reply(120_025, 'same-a', 'started subagent same'),
      call(120_026, 'same-b', 'subagent'), reply(120_027, 'same-b', 'started subagent same'),
    ))
    expect(result.branches).toMatchObject([
      { callId: 'legacy', status: 'failed', finishedAt: 4 },
      { callId: 'job-call', status: 'completed', finishedAt: 7 },
      { childId: 'unlabeled', status: 'failed' },
      { childId: 'structured-a', status: 'completed', outputTokens: 8 },
      { childId: 'structured-b', status: 'completed', outputTokens: 7 },
      { childId: 'structured-c', status: 'completed' },
      { childId: 'late', status: 'completed', durationMs: 120001 },
      { childId: 'same', status: 'pending', callId: 'same-a' },
    ])
    expect(result.branches[5]).not.toHaveProperty('outputTokens')
    expect(result.findings.map(finding => finding.kind)).toEqual(['failed', 'failed', 'high-cost-low-output'])
    assertJson(result)
  })

  it('requires meaningful review cues and rejects failed or unaddressed corrections', () => {
    const result = analyzeDelegation(trace(
      event('tool/ptc-dispatch-start', 1, { subCallId: 'no-id', name: 'Agent', arguments: {} }),
      event('tool/ptc-dispatch', 2, { subCallId: 'no-id', isError: true, content: text('Error') }),
      call(3, 'root', 'bash'), reply(4, 'root'),
      call(5, 'ignored', 'Agent'), call(6, 'ignored', 'Agent'), reply(7, 'ignored', 'Fine'),
      call(8, 'ambiguous', 'subagent'), catalog(9, 'one', 'reviewer'), catalog(10, 'two', 'reviewer'),
      reply(11, 'ambiguous', 'started subagent reviewer'),
      call(12, 'uncertain-target', 'send_message', { agent: 'reviewer', message: 'Fix this' }),
      relay(12, 'reviewer', 'Ambiguous report'),
      call(13, 'unknown-fix', 'send_message', { agent: 'missing', message: 'Fix it' }),
      call(14, 'early-fix', 'send_message', { agent: 'late', message: 'Fix it' }),
      catalog(15, 'late', 'late'), relay(16, 'late', 'An initial report'),
      call(17, 'unreviewed-fix', 'send_message', { agent: 'late', message: 'Fix it' }),
      assistant(18, 'I reviewed the work'), relay(18, 'late', 'Changed'),
      call(18, 'timing-fix', 'send_message', { agent: 'late', message: 'Fix it again' }),
      relay(19, 'late', 'Changed twice'), assistant(20, 'I reviewed it'),
      call(21, 'broken-send', 'SendMessage', { recipient: 'late', content: 'Fix the tests' }),
      reply(22, 'broken-send', 'unavailable', true),
      call(23, 'non-fix', 'send_message', { agent: 'late', message: 'Status?' }),
      call(24, 'accepted-send', 'SendMessage', { recipient: 'late', content: 'Fix the formatting' }),
      call(25, 'review-shell', 'bash', { command: 'pnpm exec vitest run' }), reply(26, 'review-shell'),
      relay(27, 'late', 'Unverified follow-up'),
      call(28, 'empty-send', 'bash', { command: 'paseo send other' }),
      call(29, 'incomplete-flag', 'bash', { command: 'paseo run --title' }),
      call(30, 'invalid-send', 'bash', { command: 'paseo send other "Address it"' }), reply(31, 'invalid-send', '[exit code: 2]'),
    ))
    expect(result.branchCount).toBe(6)
    expect(result.reviewLoops).toEqual([
      { childId: 'late', dispatchSeq: 15, reviewSeq: 22, fixSeq: 26, returnSeq: 29 },
    ])
    expect(result.completedReviewLoopCount).toBe(0)
    assertJson(result)
  })

  it('handles partial provider telemetry and PTC reads across child activations', () => {
    const result = analyzeDelegation(trace(
      call(1, 'cat', 'bash', { command: 'cat a.txt b.txt' }), reply(2, 'cat'),
      call(2, 'repeat', 'bash', { command: 'cat a.txt' }), reply(3, 'repeat'),
      call(3, 'head', 'bash', { command: 'head c.txt' }), reply(4, 'head'),
      call(4, 'sed-flag', 'bash', { command: 'sed -i file' }), reply(5, 'sed-flag'),
      call(5, 'sed-range', 'bash', { command: 'sed -n file' }), reply(6, 'sed-range'),
      call(6, 'sed-incomplete', 'bash', { command: 'sed -n' }), reply(7, 'sed-incomplete'),
      call(7, 'head-incomplete', 'bash', { command: 'head ""' }), reply(8, 'head-incomplete'),
      call(7, 'pipe', 'bash', { command: 'cat other | head' }), reply(8, 'pipe'),
      call(9, 'late-read', 'read', { path: 'b.txt' }),
      catalog(10, 'measured'), reply(11, 'late-read'),
      catalog(20, 'forked'), catalog(30, 'no-usage'), catalog(31, 'empty-child'),
    ), {
      children: {
        measured: trace(
          event('tool/ptc-dispatch-start', 10, { subCallId: 'ptc', name: 'read', arguments: { path: 'c.txt' } }),
          event('tool/ptc-dispatch', 11, { subCallId: 'ptc', content: text('read'), isError: false }),
          event('tool/ptc-dispatch-start', 11, { subCallId: 'error', name: 'read', arguments: { path: 'bad' } }),
          event('tool/ptc-dispatch', 12, { subCallId: 'error', content: text('read failed'), isError: true }),
          event('tool/ptc-dispatch', 13, { content: [] }),
          event('tool/call', 14, { callId: 'unknown-tool' }), event('tool/call', 14, { name: 'read' }),
          call(14, 'other', 'bash', { command: 'pwd' }), reply(15, 'other'),
          call(16, 'a', 'read', { path: 'a.txt' }),
          event('tool/result', 17, { message: { source: { callId: 'a' }, content: 'text' } }),
          event('user/message', 17, { source: { kind: 'agent-message' }, content: text('message from lead') }),
          event('user/message', 18, { source: { kind: 'user' }, content: text('') }),
          event('user/message', 19, { source: { kind: 'user' }, content: text('Investigate\nYour final answer is delivered automatically afterward.') }),
          event('user/message', 20, { content: text('Second prompt') }),
          event('assistant/message', 21, { usage: { totalTokens: 42 } }),
          childEnd(22), assistant(23, 'Unattributed message', { totalTokens: 2000 }),
        ),
        forked: trace(event('turn/end', 20), childEnd(21, 'forked'), assistant(23, 'Visible answer'), childEnd(24)),
        'no-usage': trace(assistant(30, 'Unknown counters', { inputTokens: 'bad', outputTokens: -1 })),
      },
    })
    expect(result.branches).toMatchObject([
      { childId: 'measured', status: 'completed', outputTokens: 0, childTokens: 42, briefTokens: 7, childFilesRead: 2, repeatedFilesRead: 2 },
      { childId: 'forked', status: 'completed', outputTokens: 8 },
      { childId: 'no-usage', status: 'pending' }, { childId: 'empty-child', status: 'pending' },
    ])
    expect(result.branches[2]).not.toHaveProperty('childTokens')
    expect(result.findings).toEqual([{ kind: 'empty-output', dispatchSeq: 17, childId: 'measured' }])
    assertJson(result)
  })

  it('handles launch and result variants without counting shell metadata as child output', () => {
    const result = analyzeDelegation(trace(
      call(1, 'old', 'bash', { command: 'paseo run "Review changes"' }),
      reply(2, 'old', '{"agentId":"old","status":"permission"}'),
      call(3, 'table', 'bash', { command: 'paseo run "Check files"' }),
      reply(4, 'table', 'AGENT ID      STATUS      PROVIDER    CWD         TITLE\ntable         completed   claude      /project    Check files'),
      call(5, 'err', 'bash', { command: 'paseo run "Check plan"' }),
      reply(6, 'err', '{"agentId":"err","status":"error"}'),
      call(7, 'structured', 'bash', { command: 'paseo run --output-schema "schema.json" "Inspect implementation"' }),
      reply(8, 'structured', '{"findings":["Tested"]}'),
      call(9, 'native-ack', 'subagent'), catalog(10, 'one'), reply(11, 'native-ack', 'started subagent one'),
      call(12, 'async', 'bash', { command: 'paseo run --no-wait "Launch once"' }),
      reply(13, 'async', 'Created agent async'),
      event('subagent/catalog', 12, { childId: 'local-dsh-child', childCreatedAt: 12, dispatchedAt: 12, mode: 'external' }),
      paseoMessage(11, 'async', 'Too early'),
      paseoMessage(14, 'async', 'permission', 'permission-required'),
      event('user/message', 15, { content: text('<paseo-system version="1" kind="agent-message">missing id</paseo-system>') }),
      paseoMessage(16, 'async', 'One result'),
      relay(16, 'local-dsh-child', 'Copied report'),
      paseoMessage(17, 'async', 'Finished', 'finished'),
      relay(18, 'local-dsh-child', 'Later note'),
      catalog(20, 'missing', 'missing', 'external'),
      call(21, 'claude', 'Agent', { run_in_background: true }), reply(22, 'claude', 'Async agent launched successfully.\nagentId: c'),
      event('user/message', 23, { content: text('<task-notification><status>completed</status></task-notification>') }),
      event('user/message', 24, { content: text('<task-notification><task-id>c</task-id><status>failed</status></task-notification>') }),
      call(30, 'ptc-run', 'bash', { command: 'paseo run "From background tool"' }), reply(31, 'ptc-run', 'started background job shell-job'),
      call(32, 'wait-reversed', 'wait_agent'), reply(31, 'wait-reversed'),
    ))
    expect(result.branches).toMatchObject([
      { childId: 'ext:paseo:old', status: 'pending' },
      { childId: 'ext:paseo:table', status: 'completed' },
      { childId: 'ext:paseo:err', status: 'failed' },
      { callId: 'structured', status: 'completed', outputTokens: 10 },
      { childId: 'one', status: 'pending' },
      { childId: 'local-dsh-child', harness: 'dsh', status: 'completed', finishedAt: 17 },
      { childId: 'missing', status: 'pending' },
      { childId: 'ext:claude:c', status: 'failed' },
      { callId: 'ptc-run', status: 'pending' },
    ])
    expect(result.branches[1]).not.toHaveProperty('outputTokens')
    assertJson(result)
  })
  it('prefers durable identities during simultaneous native launches and preserves team brief evidence', () => {
    const result = analyzeDelegation(trace(
      call(1, 'first', 'subagent', { name: 'assigned' }),
      call(2, 'second', 'subagent', { name: 'requested' }),
      teamTask(3, 'team-task', 'in_progress', 'a'),
      catalog(4, 'a', 'assigned'),
      catalog(5, 'noise', 'not-requested'),
      catalog(6, 'b', 'requested'),
      reply(7, 'first', 'started subagent a'),
      reply(8, 'second', 'started subagent requested'),
      event('team/task', 9, { teamId: 'lead', task: { id: 'late-task', ownerId: 'unnamed', status: 'in_progress' } }),
      call(10, 'unquoted', 'bash', { command: 'head "' }), reply(11, 'unquoted'),
      settled(12, 'b', 'It left no closing message.'),
    ))
    expect(result.branches).toMatchObject([
      { childId: 'a', callId: 'first', briefTokens: 9 },
      { childId: 'b', callId: 'second', status: 'completed' },
      { childId: 'noise', status: 'pending' },
      { childId: 'unnamed', briefTokens: 0 },
    ])
    expect(result.findings).toEqual([{ childId: 'b', dispatchSeq: 1, kind: 'empty-output' }])
    assertJson(result)
  })

  it('records an open review loop without a canonical child ID or a return', () => {
    const result = analyzeDelegation(trace(
      call(1, 'foreground', 'subagent', { description: 'reviewer' }),
      reply(2, 'foreground', 'Initial finding'),
      assistant(3, 'I verified the result'),
      assistant(3, 'Tests failed'),
      call(4, 'fix', 'send_message', { agent: 'reviewer', message: 'Fix this' }),
      call(4, 'another-fix', 'send_message', { agent: 'reviewer', message: 'Correct the docs' }),
      call(5, 'missing-response', 'bash', { command: 'paseo send missing "Fix this"' }),
    ))
    expect(result.reviewLoops).toEqual([{ dispatchSeq: 0, reviewSeq: 2, fixSeq: 4 }])
    expect(result.completedReviewLoopCount).toBe(0)
    assertJson(result)
  })

  it('keeps a timed-out Paseo follow-up open and keeps an errored return from opening another review loop', () => {
    const result = analyzeDelegation(trace(
      call(1, 'spawn', 'bash', { command: 'paseo run --json --no-wait "Review the work"' }),
      reply(2, 'spawn', '{"agentId":"paseo-worker","status":"running"}'),
      paseoMessage(3, 'paseo-worker', 'There is a problem'),
      assistant(4, 'I reviewed the output'),
      call(5, 'fix', 'bash', { command: 'paseo send paseo-worker "Fix the output"' }),
      reply(8, 'fix', '{"agentId":"paseo-worker","status":"timeout"}'),
      paseoMessage(9, 'paseo-worker', 'Error', 'errored'),
      assistant(10, 'I verified the result'),
      call(11, 'next', 'bash', { command: 'paseo send paseo-worker "Address the error"' }),
      reply(12, 'next', 'started background job shell-job'),
    ))
    expect(result.reviewLoops).toEqual([
      { childId: 'ext:paseo:paseo-worker', dispatchSeq: 0, reviewSeq: 3, fixSeq: 4, returnSeq: 6, fixMs: 4 },
    ])
    expect(result.completedReviewLoopCount).toBe(0)
    assertJson(result)
  })
  it('measures waits inside a PTC program through the actual wait sub-call', () => {
    const result = analyzeDelegation(trace(
      catalog(1, 'worker'),
      call(2, 'code', 'run_code', { code: 'return wait_agent({});' }),
      event('tool/ptc-dispatch-start', 3, { rootCallId: 'code', subCallId: 'wait', name: 'wait_agent', arguments: {} }),
      event('tool/ptc-dispatch', 7, { subCallId: 'wait', content: text('{"timedOut":false}'), isError: false }),
      reply(8, 'code', 'Program complete'),
      settled(9, 'worker', 'Its closing message: Updated files'),
    ))
    expect(result.serialWaitMs).toBe(4)
    expect(result.peakConcurrency).toBe(1)
  })

  it('accepts raw CanonicalEvent timestamps and Antigravity view_file reads across parent and child', () => {
    const canonical = (rows: ReturnType<typeof event>[]) => rows.map(({ type, time, data }, seq) => ({ seq, timestamp: time, type, data }))
    const result = analyzeDelegation(canonical([
      call(1, 'view-parent', 'view_file', { AbsolutePath: '/workspace/src/shared.ts' }),
      reply(2, 'view-parent', 'file content'),
      call(3, 'view-missing', 'view_file', {}),
      reply(4, 'view-missing', 'missing path'),
      call(10, 'invoke', 'invoke_subagent', { Role: 'Auditor', Prompt: 'Audit shared file' }),
      reply(12, 'invoke', JSON.stringify({ conversationId: 'auditor' })),
      catalog(12, 'ext:antigravity:auditor', 'Auditor', 'external'),
    ]), {
      children: {
        'ext:antigravity:auditor': canonical([
          call(14, 'view-shared', 'view_file', { AbsolutePath: '/workspace/src/shared.ts' }),
          reply(15, 'view-shared', 'file content'),
          call(16, 'view-extra', 'view_file', { AbsolutePath: '/workspace/src/extra.ts' }),
          reply(17, 'view-extra', 'extra content'),
          assistant(20, 'Audit report', { totalTokens: 80 }),
          childEnd(25),
        ]),
      },
    })
    expect(result.branches).toMatchObject([{
      childId: 'ext:antigravity:auditor',
      source: 'antigravity',
      dispatchedAt: 10,
      finishedAt: 25,
      durationMs: 15,
      status: 'completed',
      childTokens: 80,
      childFilesRead: 2,
      repeatedFilesRead: 1,
      repeatedExplorationRate: 0.5,
    }])
    assertJson(result)
  })

  it('handles standalone tool/ptc-dispatch events without a prior start in parent and child', () => {
    const result = analyzeDelegation(trace(
      call(1, 'code', 'run_code', { code: 'dispatch()' }),
      event('tool/ptc-dispatch', 2, { rootCallId: 'code', subCallId: 'solo-read', name: 'read', arguments: { path: 'src/solo.ts' }, content: text('data'), isError: false }),
      catalog(3, 'solo-child', 'solo'),
      event('tool/ptc-dispatch', 3, { rootCallId: 'code', subCallId: 'solo-launch', name: 'subagent', arguments: { prompt: 'Inspect solo' }, content: text('started subagent solo'), isError: false }),
      event('tool/ptc-dispatch', 4, { subCallId: 'orphan', content: text('ignored') }),
      reply(5, 'code', 'done'),
      settled(10, 'solo-child', 'Its closing message: Checked solo'),
    ), {
      children: {
        'solo-child': trace(
          event('tool/ptc-dispatch', 6, { subCallId: 'child-solo-read', name: 'read', arguments: { path: 'src/solo.ts' }, content: text('data'), isError: false }),
          event('tool/ptc-dispatch', 7, { subCallId: 'child-orphan', content: text('ignored') }),
          assistant(8, 'Checked solo', { totalTokens: 60 }),
          childEnd(9),
        ),
      },
    })
    expect(result).toMatchObject({ branchCount: 1, peakConcurrency: 1, serialWaitMs: 0 })
    expect(result.branches).toMatchObject([{
      childId: 'solo-child',
      callId: 'solo-launch',
      dispatchedAt: 3,
      finishedAt: 10,
      status: 'completed',
      childFilesRead: 1,
      repeatedFilesRead: 1,
      repeatedExplorationRate: 1,
    }])
    assertJson(result)
  })

  it('classifies blocking Claude TaskOutput calls as serial wait and ignores non-blocking polls', () => {
    const result = analyzeDelegation(trace(
      call(10, 'bg', 'Agent', { prompt: 'Run audit', run_in_background: true }),
      reply(11, 'bg', 'Async agent launched successfully.\nagentId: claude-w'),
      call(15, 'poll', 'TaskOutput', { task_id: 'claude-w', block: false }),
      reply(18, 'poll', 'running'),
      call(20, 'block-wait', 'TaskOutput', { task_id: 'claude-w', block: true }),
      reply(35, 'block-wait', 'finished'),
      call(40, 'default-wait', 'TaskOutput', { task_id: 'claude-w' }),
      reply(45, 'default-wait', 'finished'),
      event('developer/message', 50, { message: { content: text('<task-notification><task-id>claude-w</task-id><status>completed</status><result>Audit done.</result></task-notification>') } }),
    ))
    expect(result).toMatchObject({ branchCount: 1, peakConcurrency: 1, serialWaitMs: 20 })
    expect(result.branches).toMatchObject([{ childId: 'ext:claude:claude-w', status: 'completed', durationMs: 40 }])
    assertJson(result)
  })

  it('caps pending tool tracking at 512 entries and skips claimed catalog candidates without quadratic scans', () => {
    const rows = [
      call(1, 'evicted-launch', 'Agent', { prompt: 'Long task' }),
      catalog(10, 'w0', 'worker'),
      catalog(11, 'w1', 'worker'),
      catalog(12, 'w2', 'worker'),
      call(10, 'l0', 'subagent', { name: 'worker' }),
      reply(10, 'l0', 'started subagent worker'),
      call(10, 'l1', 'subagent', { name: 'worker' }),
      reply(11, 'l1', 'started subagent worker'),
      call(10, 'l2', 'subagent', { name: 'worker' }),
      reply(12, 'l2', 'started subagent worker'),
    ]
    for (let i = 0; i < 512; i++) rows.push(call(20, `pad-${i}`, 'bash', { command: 'true' }))
    rows.push(reply(100, 'evicted-launch', 'Finished after eviction.\nagentId: evicted-a'))
    const result = analyzeDelegation(trace(...rows))
    expect(result.branches).toMatchObject([
      { callId: 'evicted-launch', childId: 'ext:claude:evicted-a', status: 'completed', finishedAt: 100 },
      { callId: 'l0', childId: 'w0', status: 'pending' },
      { callId: 'l1', childId: 'w1', status: 'pending' },
      { callId: 'l2', childId: 'w2', status: 'pending' },
    ])
    assertJson(result)
  })

  it('tracks direct codex exec background tasks, codex exec resume review loops, claude -p, and command-substituted paseo runs', () => {
    const codexA = '01a26bda-c3ae-7241-b550-98af7ca2b876'
    const codexB = '01a26bda-b3ff-7793-b7fc-17f20924cccb'
    const claudeA = '11111111-2222-3333-4444-555555555555'
    const result = analyzeDelegation(trace(
      call(10, 'bg-a', 'bash', {
        command: 'codex exec -m gpt-6.2-sol -o /tmp/phase1_a.md "Implement phase 1A"',
        description: 'Phase 1A Codex',
      }),
      call(10, 'bg-b', 'bash', {
        command: 'codex exec -m gpt-6.2-sol "Implement phase 1B"',
      }),
      reply(11, 'bg-a', 'Tool is running as a background task with task id: conv/task-1\nstarted background job antigravity:1:0'),
      reply(11, 'bg-b', 'Tool is running as a background task with task id: conv/task-2\nstarted background job antigravity:1:1'),
      event('developer/message', 40, {
        message: {
          content: text(`<SYSTEM_MESSAGE>\nTask id "conv/task-1" finished with result:\nCommand exited with code 0.\nmodel: gpt-6.2-sol\nsession id: ${codexA}\nImplemented A.\ntokens used\n120,000\n</SYSTEM_MESSAGE>`),
        },
      }),
      event('developer/message', 45, {
        message: {
          content: text(`<SYSTEM_MESSAGE>\nTask id "conv/task-2" finished with result:\nCommand exited with code 1.\nsession id: ${codexB}\nERROR: quota reached\n</SYSTEM_MESSAGE>`),
        },
      }),
      event('assistant/message', 50, { message: { content: text('审查完成，发现 1 项问题需要修复') } }),
      call(55, 'fix-a', 'bash', { command: `codex exec resume ${codexA} "请修复 1 项审查问题"` }),
      reply(56, 'fix-a', 'Tool is running as a background task with task id: conv/task-3\nstarted background job antigravity:5:0'),
      event('developer/message', 70, {
        message: {
          content: text(`<SYSTEM_MESSAGE>\nTask id "conv/task-3" finished with result:\nCommand exited with code 0.\nsession id: ${codexA}\nFixed.\ntokens used\n15,000\n</SYSTEM_MESSAGE>`),
        },
      }),
      event('assistant/message', 75, { message: { content: text('复核通过') } }),
      call(80, 'sync-claude', 'bash', { command: 'claude -p --output-format json "Check docs"' }),
      reply(90, 'sync-claude', JSON.stringify({ session_id: claudeA, result: 'Docs verified' })),
      event('assistant/message', 92, { message: { content: text('Review found typo') } }),
      call(95, 'fix-claude', 'bash', { command: `claude -p --resume ${claudeA} "Fix typo"` }),
      reply(105, 'fix-claude', 'Fixed typo.\n[exit code: 0]'),
      call(106, 'fix-codex-sync', 'bash', { command: `codex exec resume ${codexA} "Fix remaining warning"` }),
      reply(108, 'fix-codex-sync', 'Fixed.\ntokens used\n5,000\n[exit code: 0]'),
      call(109, 'codex-no-id', 'bash', { command: 'codex exec "No session id output"' }),
      reply(109, 'codex-no-id', 'plain output'),
      call(110, 'sub-paseo', 'bash', { command: 'ID=$(paseo run --no-wait --json --title "Sub Worker" --prompt-file plan.md)' }),
      reply(112, 'sub-paseo', '{"agentId":"sub-paseo-1","status":"running"}'),
      call(113, 'paseo-bg-fix', 'bash', { command: 'paseo send sub-paseo-1 "Fix bg issue"' }),
      reply(114, 'paseo-bg-fix', 'Tool is running as a background task with task id: conv/task-paseo\nstarted background job antigravity:9:0'),
      event('developer/message', 115, { content: text('Unrelated developer note') }),
      event('developer/message', 116, { message: { content: text('Task id "conv/task-missing" finished with result:\nOK') } }),
      event('developer/message', 117, { message: { content: text('<SYSTEM_MESSAGE>\nTask id "conv/task-paseo" finished with result:\n{"agentId":"sub-paseo-1","status":"completed"}\n</SYSTEM_MESSAGE>') } }),
      call(118, 'empty-bg-fix', 'bash', { command: `codex exec resume ${codexA} "Fix again"` }),
      reply(119, 'empty-bg-fix', 'Tool is running as a background task with task id: conv/task-4\nstarted background job antigravity:10:0'),
      event('developer/message', 120, { message: { content: text('Task id "conv/task-4" finished with result:\nCommand exited with code 0.\nDone') } }),
    ), { hostId: 'citrus' })
    expect(result.branchCount).toBe(5)
    expect(result.peakConcurrency).toBe(2)
    expect(result.branches).toMatchObject([
      {
        source: 'codex',
        harness: 'codex',
        childId: `ext:codex@citrus:${codexA}`,
        label: 'Phase 1A Codex',
        status: 'completed',
        durationMs: 30,
        childTokens: 120000,
      },
      {
        source: 'codex',
        harness: 'codex',
        childId: `ext:codex@citrus:${codexB}`,
        status: 'failed',
        durationMs: 35,
      },
      {
        source: 'claude',
        harness: 'claude',
        childId: `ext:claude@citrus:${claudeA}`,
        status: 'completed',
        durationMs: 10,
      },
      {
        source: 'codex',
        harness: 'codex',
        status: 'completed',
      },
      {
        source: 'paseo',
        childId: 'ext:paseo@citrus:sub-paseo-1',
        label: 'Sub Worker',
        status: 'pending',
      },
    ])
    expect(result.reviewLoops).toMatchObject([
      { childId: `ext:codex@citrus:${codexA}`, fixMs: 15, recheckSeq: 10 },
      { childId: `ext:codex@citrus:${codexA}`, fixMs: 2 },
      { childId: `ext:claude@citrus:${claudeA}`, fixMs: 10 },
    ])
    assertJson(result)
  })

  it('classifies CLI catalogs accurately, avoids failed-launch double counting, guards sync fixes, and handles chained codex calls', () => {
    const failedCodex = '01a26bda-c3ae-7241-b550-98af7ca2b876'
    const chainA = '01a26bbb-065a-7231-a883-41d648fec76b'
    const orphanCodex = '01a26ccc-065a-7231-a883-41d648fec76b'
    const result = analyzeDelegation(trace(
      call(10, 'fail-sync', 'bash', { command: 'codex exec "Failing run"' }),
      reply(20, 'fail-sync', `session id: ${failedCodex}\nERROR: quota\n[exit code: 1]`, true),
      event('subagent/catalog', 20, { childId: `ext:codex:${failedCodex}`, childCreatedAt: 10, dispatchedAt: 10, mode: 'external', origin: 'cli', label: 'Failing run' }),
      event('subagent/catalog', 25, { childId: `ext:codex:${orphanCodex}`, childCreatedAt: 25, dispatchedAt: 25, mode: 'external', origin: 'cli', label: 'Orphan CLI' }),
      call(30, 'chain-codex', 'bash', { command: 'codex exec "First" && codex exec "Second"' }),
      reply(40, 'chain-codex', `session id: ${chainA}\nDone\n[exit code: 0]`),
      event('assistant/message', 45, { message: { content: text('准备去验证这个问题') } }),
      event('assistant/message', 46, { message: { content: text('已复核，发现 1 个问题') } }),
      call(50, 'sync-fix-table', 'bash', { command: `codex exec resume ${chainA} "Fix issue"` }),
      reply(60, 'sync-fix-table', 'tests  completed\nAll good\n[exit code: 0]'),
      call(70, 'bg-chain', 'bash', { command: 'codex exec "BG 1" && codex exec "BG 2"' }),
      reply(71, 'bg-chain', 'Tool is running as a background task with task id: conv/task-bg-chain\nstarted background job antigravity:7:0'),
      event('developer/message', 80, { message: { content: text(`Task id "conv/task-bg-chain" finished with result:\nCommand exited with code 0.\nsession id: ${orphanCodex}\nDone`) } }),
    ))
    expect(result.branches.filter(branch => branch.childId === `ext:codex:${failedCodex}`)).toMatchObject([
      { source: 'codex', harness: 'codex', status: 'failed', childId: `ext:codex:${failedCodex}` },
    ])
    expect(result.branches.find(branch => branch.childId === `ext:codex:${orphanCodex}`)).toMatchObject({
      source: 'codex',
      harness: 'codex',
      status: 'completed',
    })
    expect(result.reviewLoops).toMatchObject([{ childId: `ext:codex:${chainA}`, reviewSeq: 7, fixMs: 10 }])
    assertJson(result)
  })
})
