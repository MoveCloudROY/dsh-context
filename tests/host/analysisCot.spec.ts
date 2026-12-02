import { describe, expect, test } from 'vitest'
import { analyzeCot } from '../../src/host/analysis/cot'

function reasoning(text: string) {
  return { type: 'reasoning', text }
}

function text(value: string) {
  return { type: 'text', text: value }
}

function event(seq: number, type: string, data: unknown = {}) {
  return { seq, type, data }
}

function assistant(seq: number, thought: string, step = seq, turn = 1) {
  return event(seq, 'assistant/message', { turn, step, message: { role: 'assistant', content: [reasoning(thought)] } })
}

function call(seq: number, id: string, name: string, args: Record<string, unknown> | string = {}, position = {}) {
  return event(seq, 'tool/call', { ...position, callId: id, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) })
}

function result(seq: number, id: string, output: string, isError = false, data = {}) {
  return event(seq, 'tool/result', { ...data, message: { role: 'tool', source: { kind: 'tool', callId: id }, content: [text(output)], isError } })
}

function failure(seq: number, id: string, output: string) {
  return result(seq, id, output, true, { error: { code: 'FS_NOT_FOUND', reason: output } })
}

function read(seq: number, path: string, output: string, offset = 1) {
  const id = `read-${seq}`
  return [call(seq, id, 'read', { path, offset }), result(seq + 1, id, output)]
}

function findingsOf(result: ReturnType<typeof analyzeCot>) {
  return result.findings.map(({ kind, seq }) => [kind, seq] as const)
}

describe('analyzeCot', () => {
  test('reports unavailable analysis for Paseo metadata stubs and accepts malformed log rows', () => {
    const empty = analyzeCot([])
    expect(analyzeCot([null, [], 8, {}, event(-1, 'turn/end'), event(1.5, 'tool/call'), event(2, 'tool/call', null)]))
      .toStrictEqual(empty)
    expect(empty).toStrictEqual({
      cotFidelity: 'none', reasoningTokens: 0, answerTokens: 0, toolCalls: 0,
      reasoningToAnswerRatio: null, reasoningPerToolCall: null, withinStepRepeatRate: null, adjacentStepRepeatRate: null,
      backtrackSignals: 0, toolErrorLoops: 0, planAlignmentRate: null, errorRecoveryRate: null, compactionForgettingRate: null,
      findings: [], steps: [],
    })
    const metadata = [event(1, 'session/title', { title: 'Paseo task' }), event(2, 'subagent/catalog', { mode: 'external' })]
    expect(analyzeCot(metadata, { cotFidelity: 'none' })).toStrictEqual(empty)
    expect(analyzeCot(metadata, { cotFidelity: 'summary' })).toStrictEqual(empty)
    const telemetry = event(3, 'assistant/message', {
      turn: '2', step: -1,
      message: { content: [null, 42, { type: 'reasoning', text: 8 }, reasoning('   '), text('Done'), { type: 'future', text: '?' }] },
      usage: { reasoningTokens: '45', outputTokens: '30' },
    })
    const unavailable = analyzeCot([
      event(0, 'assistant/message', { message: { content: 'invalid' } }),
      event(1, 'tool/call', { name: 'read' }), event(2, 'tool/call', { callId: 'empty', arguments: '{}' }), telemetry,
      event(4, 'tool/call', { callId: 'empty', name: 'read', arguments: [] }),
      event(5, 'tool/result'), event(6, 'tool/result', { message: {} }), result(7, 'unknown', 'orphan'),
    ])
    expect(unavailable).toStrictEqual({ ...empty, reasoningTokens: 30, answerTokens: 5 })
    expect(analyzeCot([assistant(1, 'On second thought I should start over')], { cotFidelity: 'none' })).toMatchObject({
      cotFidelity: 'none', reasoningTokens: 0, backtrackSignals: 0, findings: [],
    })
  })

  test('suppresses detail and retry-loop counts when reasoning is unavailable', () => {
    const rows = Array.from({ length: 3 }, (_, index) => [
      assistant(3 * index, ''), call(3 * index + 1, `retry-${index}`, 'read'), failure(3 * index + 2, `retry-${index}`, 'Missing file'),
    ]).flat()
    expect(analyzeCot(rows)).toStrictEqual({ ...analyzeCot([]), toolCalls: 3 })
  })

  test('matches DSH generated token accounting and flags extreme thinking-to-action balances', () => {
    const rows = [
      call(0, 'orphan', 'read'),
      event(1, 'assistant/message', {
        turn: 1, step: 0,
        message: { content: [reasoning('This took a long time.'), text('Done')] },
        usage: { reasoningTokens: '1200.4', outputTokens: '1000' },
      }),
      event(2, 'assistant/message', {
        turn: 1, step: 1, message: { content: [] }, usage: { reasoningTokens: 0 },
      }),
      call(3, 'a', 'read', {}, { turn: 1, step: 1 }), call(4, 'b', 'edit', {}, { turn: 1, step: 1 }),
      call(5, 'c', 'bash', {}, { turn: 1, step: 1 }), call(6, 'd', 'read', {}, { turn: 0, step: 1 }),
      call(7, 'e', 'read', {}, { turn: 1, step: 0 }),
      event(8, 'assistant/message', {
        message: { content: [reasoning('abcd'), reasoning('abcde'), text('abcdefgh')] },
        usage: { reasoningTokens: Number.MAX_VALUE, outputTokens: Infinity },
      }),
    ]
    const analysis = analyzeCot(rows)
    expect(analysis).toMatchObject({
      cotFidelity: 'plaintext', reasoningTokens: 1011, answerTokens: 11, toolCalls: 6,
      reasoningToAnswerRatio: 1011 / 11, reasoningPerToolCall: 1011 / 6,
      findings: [{ kind: 'overthinking', seq: 1, turn: 1, step: 0 }, { kind: 'underthinking', seq: 2, turn: 1, step: 1 }],
    })
    expect(analysis.steps.map(step => step.toolCalls)).toEqual([0, 3, 0])
    const noAnswer = analyzeCot([assistant(1, 'abcd')])
    expect(noAnswer.reasoningToAnswerRatio).toBeNull()
    expect(noAnswer.reasoningPerToolCall).toBeNull()
    const guess = analyzeCot([assistant(1, 'a'.repeat(1200))], { cotFidelity: 'summary' })
    expect(guess.cotFidelity).toBe('summary')
    expect(guess.findings).toEqual([])
  })

  test('uses the full current and previous steps for repeated 5-grams and recognizes backtracking', () => {
    const repeated = 'one two three four five one two three four five'
    const analysis = analyzeCot([
      assistant(1, repeated), assistant(2, repeated.toUpperCase()), assistant(3, 'On second thought, revert and start over.'),
      assistant(4, repeated, 1, 2), event(5, 'user/message', { source: { kind: 'user' } }), assistant(6, repeated, 1, 3),
    ])
    expect(analysis.steps.map(step => [step.withinStepRepeatRate, step.adjacentStepRepeatRate])).toEqual([
      [1 / 6, null], [1 / 6, 1], [0, 0], [1 / 6, null], [1 / 6, null],
    ])
    expect(analysis).toMatchObject({ withinStepRepeatRate: 4 / 27, adjacentStepRepeatRate: 6 / 9, backtrackSignals: 3 })
    expect(findingsOf(analysis)).toEqual([['repetition', 2], ['backtracking', 3]])
    const unicode = '\u4e00\u4e8c\u4e09\u56db\u4e94\u4e00\u4e8c\u4e09\u56db\u4e94'
    expect(analyzeCot([assistant(1, `${unicode} \u56de\u9000`)]).backtrackSignals).toBe(1)
    expect(analyzeCot([assistant(1, unicode)]).withinStepRepeatRate).toBe(1 / 6)
  })

  test('matches Claude plan targets via actual tool arguments and never binds a later call to an earlier plan', () => {
    const analysis = analyzeCot([
      assistant(1, 'Read ./src/main.ts:42. Run pnpm test. Look up findReport and `handler`; avoid `src/unused.ts`.', 0),
      call(2, 'read', 'read', { file_path: 'src/main.ts' }, { turn: 1, step: 0 }),
      call(3, 'run', 'bash', { command: 'pnpm  test --suite report', extra: [null, 2, { symbols: 'findReport handler' }] }, { turn: 1, step: 0 }),
      assistant(4, 'Execute pnpm test. Use `pnpm test --suite report` and `src/unused.ts`.', 1),
      call(5, 'diff', 'apply_patch', '*** Update File: src/unused.ts', { turn: 1, step: 1 }),
      assistant(6, 'Modify src/exact.ts.', 2), call(7, 'wrong', 'edit', { path: 'src/exact.ts.bak' }, { turn: 1, step: 2 }),
      event(8, 'user/message', { source: { kind: 'user' } }), call(9, 'late', 'read', { path: 'src/exact.ts' }),
      assistant(10, 'Consider `src/not-called.ts`'),
    ])
    expect(analysis.steps.map(step => [step.planReferences, step.matchedPlanReferences])).toEqual([[5, 4], [2, 1], [1, 0], [0, 0]])
    expect(analysis.planAlignmentRate).toBe(5 / 8)
    expect(findingsOf(analysis)).toContainEqual(['plan-drift', 6])
  })

  test('retains Codex summary fidelity and uses normalized shell results to track a recovery', () => {
    const analysis = analyzeCot([
      { seq: 0, timestamp: 10, type: 'assistant/message', data: {
        turn: 1, step: 0, message: { content: [reasoning('Run pnpm test')] },
        usage: { inputTokens: 200, reasoningTokens: 24, outputTokens: 27 },
      } },
      call(1, 'run', 'bash', { command: 'pnpm test' }, { turn: 1, step: 0 }),
      event(2, 'tool/result', { message: { toolCallId: 'run', content: [text('TypeError: stale cache'), text('[exit code: 1]')] } }),
      assistant(3, 'The TypeError points at the cache. Change the test filter.', 1),
      call(4, 'changed', 'bash', { command: 'pnpm test --cache false' }), result(5, 'changed', '[exit code: 0]'),
    ], { cotFidelity: 'summary' })
    expect(analysis).toMatchObject({ cotFidelity: 'summary', errorRecoveryRate: 1, planAlignmentRate: 1 })
    expect(analysis.steps[0]?.reasoningTokens).toBe(24)
  })

  test('uses only reported reasoning tokens and requires complete counts for summary ratios', () => {
    const step = (seq: number, usage: unknown) => event(seq, 'assistant/message', {
      message: { content: [reasoning('Run pnpm test.'), text('Done')] }, usage,
    })
    const tool = call(3, 'test', 'bash', { command: 'pnpm test' })
    const options = { cotFidelity: 'summary' } as const
    const uncounted = { reasoningTokens: 0, reasoningToAnswerRatio: null, reasoningPerToolCall: null, planAlignmentRate: 1 }
    expect(analyzeCot([step(1, {}), tool], options)).toMatchObject({ ...uncounted, steps: [{ reasoningTokens: 0 }] })
    expect(analyzeCot([step(1, { reasoningTokens: 20 }), step(2, {}), tool], options)).toMatchObject({ ...uncounted, reasoningTokens: 20 })
    expect(analyzeCot([step(1, { reasoningTokens: 20 }), step(2, { reasoningTokens: 0 }), tool], options)).toMatchObject({
      reasoningTokens: 20, reasoningToAnswerRatio: 2, reasoningPerToolCall: 20,
    })
  })

  test('uses Antigravity normalized actions and requires a cited error and a pivot within two steps', () => {
    const analysis = analyzeCot([
      assistant(1, 'Inspect a configuration file.'),
      call(2, 'missing', 'read', { path: 'src/config.ts' }), failure(3, 'missing', 'No such file or directory'),
      call(4, 'denied', 'bash', { command: 'git status' }), result(5, 'denied', 'Permission denied', true),
      assistant(6, 'FS_NOT_FOUND suggests an invalid path.'), call(7, 'retry', 'read', { path: 'src/config.ts' }),
      assistant(8, 'Find the configuration using another tool.'), call(9, 'search', 'glob', { pattern: '**/config.ts' }),
      event(10, 'turn/end'),
      call(11, 'final', 'bash', { command: 'git status' }), result(12, 'final', 'Connection refused', true),
      assistant(13, 'No further tools yet.'),
    ], { cotFidelity: 'plaintext' })
    expect(analysis.errorRecoveryRate).toBe(1 / 2)
    expect(findingsOf(analysis)).toContainEqual(['unrecovered-error', 5])
    expect(findingsOf(analysis)).not.toContainEqual(['unrecovered-error', 12])
  })

  test('scores only failures with visible follow-up and closes the window at the end of a turn', () => {
    const analysis = analyzeCot([
      assistant(1, 'Try the first command.'), call(2, 'timeout', 'bash'), result(3, 'timeout', '[timed out after 10ms]'),
      call(4, 'denied', 'pwsh'), result(5, 'denied', '[sandbox: file access denied under /tmp]'),
      call(6, 'runner', 'run_code'), result(7, 'runner', '[exit code: 42]'),
      call(8, 'opaque', 'fetch'), event(9, 'tool/result', { message: { toolCallId: 'opaque', isError: true, content: [] } }),
      assistant(10, 'Trying to recover.'),
      event(11, 'user/message', { source: { kind: 'plugin', form: 'recall' } }),
      event(12, 'user/message', { content: [text('Next task')] }),
      call(13, 'hidden', 'bash'), result(14, 'hidden', 'Failed to spawn child', true),
      assistant(15, ''), assistant(16, ''), assistant(17, 'Continue.', 0, 2),
    ])
    expect(analysis.errorRecoveryRate).toBe(0)
    expect(analysis.findings.filter(finding => finding.kind === 'unrecovered-error').map(finding => finding.seq)).toEqual([3, 5])
  })

  test('distinguishes consecutive retry loops from the same failure in one parallel tool batch', () => {
    const analysis = analyzeCot([
      assistant(1, 'Checking for files.'),
      call(2, 'a', 'read'), failure(3, 'a', 'Missing a'),
      call(4, 'b', 'read'), failure(5, 'b', 'Missing b'),
      call(6, 'c', 'read'), failure(7, 'c', 'Missing c'),
      assistant(8, 'Continue looking.'), call(9, 'd', 'read'), failure(10, 'd', 'Missing d'),
      assistant(11, 'Try a new candidate.'), call(12, 'e', 'read'), failure(13, 'e', 'Missing e'),
      assistant(14, 'Try another file.'), call(15, 'f', 'read'), failure(16, 'f', 'Missing f'),
      call(17, 'g', 'read'), result(18, 'g', 'ok', false, { error: { code: 'FS_NOT_FOUND' } }),
      assistant(19, 'Go again.'), call(20, 'h', 'read'), failure(21, 'h', 'Missing h'),
    ])
    expect(analysis.toolErrorLoops).toBe(1)
    expect(analysis.findings.filter(finding => finding.kind === 'tool-error-loop')).toEqual([{ kind: 'tool-error-loop', seq: 13 }])
  })

  test('recognizes repeated failures and unchanged read windows across compactions', () => {
    const analysis = analyzeCot([
      assistant(1, 'Read the sources.'),
      ...read(2, './src/a.ts', 'original'), ...read(4, 'src/a.ts', 'second window', 10),
      ...read(6, 'src/b.ts', 'original'), ...read(8, 'src/c.ts', 'original'),
      call(10, 'early-failure', 'read', { path: 'old.ts' }), failure(11, 'early-failure', 'Missing old.ts'),
      event(12, 'compaction/summary', { compactionId: 'dsh-1' }),
      ...read(13, 'src/a.ts', 'original'), ...read(15, 'src/a.ts', 'original'), ...read(17, 'src/a.ts', 'changed externally', 10),
      call(19, 'write-b', 'str_replace_editor', { command: 'str_replace', path: 'src/b.ts' }), result(20, 'write-b', 'updated'),
      ...read(21, 'src/b.ts', 'original'),
      call(23, 'write-c', 'edit', { file_path: 'src/c.ts' }), result(24, 'write-c', 'Could not apply patch', true),
      ...read(25, 'src/c.ts', 'original'),
      call(27, 'new-failure', 'read', { path: 'new.ts' }), failure(28, 'new-failure', 'Missing new.ts'),
      event(29, 'compaction/prune'), ...read(30, 'src/a.ts', 'original'),
      event(32, 'context/compact'), ...read(33, 'src/a.ts', 'changed externally', 10),
      call(35, 'empty', 'read_image', { path: 'image.png' }), event(36, 'tool/result', { message: { toolCallId: 'empty', content: [] } }),
      call(37, 'meta', 'read', { path: './alias.ts' }), result(38, 'meta', 'different path', false, { meta: { path: 'src/final.ts' } }),
    ])
    expect(analysis.compactionForgettingRate).toBe(4 / 10)
    expect(findingsOf(analysis).filter(([kind]) => kind.startsWith('post-compaction-'))).toEqual([
      ['post-compaction-reread', 14], ['post-compaction-reread', 26], ['post-compaction-error', 28],
      ['post-compaction-reread', 34],
    ])
  })

  test('keeps a native prune scoped even when it shadows an earlier result', () => {
    const analysis = analyzeCot([
      assistant(1, 'Inspect the file.'), ...read(2, 'src/a.ts', 'original'),
      event(4, 'compaction/prune', { shadowedSeqs: [3] }), ...read(5, 'src/a.ts', 'original'),
    ])
    expect(analysis.compactionForgettingRate).toBeNull()
    expect(findingsOf(analysis)).toEqual([])
  })

  test('uses stopped shells and signals as evidence for error recovery', () => {
    const analysis = analyzeCot([
      assistant(1, 'Try both commands.'),
      call(2, 'signal', 'bash'), result(3, 'signal', '[killed by signal: SIGTERM]'),
      call(4, 'stop', 'pwsh'), result(5, 'stop', '[stopped: interrupted]'),
      assistant(6, 'Signal SIGTERM stopped the scripts. Read the logs.'),
      call(7, 'logs', 'read', { path: 'run.log' }),
    ])
    expect(analysis.errorRecoveryRate).toBe(1)
    expect(analysis.findings).toEqual([])
  })

  test('invalidates successful Codex patches and Antigravity edits while preserving other reads', () => {
    const paths = ['/src/replace.ts', '/src/multi.ts', '/src/other.ts']
    const view = (seq: number, path: string) => [
      call(seq, `view-${seq}`, 'view_file', { AbsolutePath: path, StartLine: 1, EndLine: 2 }), result(seq + 1, `view-${seq}`, 'same lines'),
    ]
    const patch = [
      '*** Begin Patch', '*** Update File: ./src/move.ts', '*** Move to: src/dest.ts', '*** Delete File: src/remove.ts', '*** End Patch',
    ].join('\r\n')
    const jsonPatch = { input: '*** Begin Patch\n*** Add File: src/json.ts \n*** End Patch' }
    const analysis = analyzeCot([
      assistant(1, 'Inspect source files.'), ...view(2, paths[0]), ...view(4, paths[1]), ...view(6, paths[2]),
      ...read(8, 'src/move.ts', 'same lines'), ...read(10, 'src/dest.ts', 'same lines'), ...read(12, 'src/remove.ts', 'same lines'),
      ...read(14, 'src/json.ts', 'same lines'),
      event(16, 'context/compact'),
      call(17, 'replace', 'replace_file_content', { TargetFile: paths[0] }), result(18, 'replace', 'success'),
      call(19, 'multi', 'multi_replace_file_content', { TargetFile: paths[1] }), result(20, 'multi', 'success'),
      call(21, 'patch', 'apply_patch', patch), result(22, 'patch', 'success'),
      call(23, 'json-patch', 'apply_patch', jsonPatch), result(24, 'json-patch', 'success'),
      call(25, 'failed', 'apply_patch', '*** Update File: /src/other.ts'), result(26, 'failed', 'Rejected patch', true),
      ...view(27, paths[0]), ...view(29, paths[1]), ...view(31, paths[2]),
      ...read(33, 'src/move.ts', 'same lines'), ...read(35, 'src/dest.ts', 'same lines'), ...read(37, 'src/remove.ts', 'same lines'),
      ...read(39, 'src/json.ts', 'same lines'),
      call(41, 'malformed-view', 'view_file'), result(42, 'malformed-view', 'unknown'),
      call(43, 'malformed-edit', 'replace_file_content'), result(44, 'malformed-edit', 'unknown'),
    ])
    expect(analysis.compactionForgettingRate).toBe(1 / 8)
    expect(findingsOf(analysis).filter(([kind]) => kind.startsWith('post-compaction-'))).toEqual([['post-compaction-reread', 32]])
  })

  test('matches short argument fields and skips large body strings', () => {
    const analysis = analyzeCot([
      assistant(1, 'Write src/main.ts and check src/mentioned.ts.'),
      call(2, 'edit', 'write', { path: 'src/main.ts', content: `${' '.repeat(2050)}src/mentioned.ts` }),
      assistant(3, 'Use `pnpm` and `object methods here`. Run pnpm test.'), call(4, 'test', 'bash', { command: 'pnpm test' }),
    ])
    expect(analysis.steps.map(step => [step.planReferences, step.matchedPlanReferences])).toEqual([[2, 1], [2, 2]])
  })

  test('bounds pending calls and preserves full action totals', () => {
    const pending = Array.from({ length: 513 }, (_, index) => call(index + 2, `pending-${index}`, 'read'))
    const before = [assistant(1, 'Inspect files.'), ...pending, event(515, 'context/compact'), failure(516, 'pending-0', 'Missing')]
    expect(analyzeCot(before)).toMatchObject({ toolCalls: 513, compactionForgettingRate: null })
    expect(analyzeCot([...before, failure(517, 'pending-512', 'Missing')])).toMatchObject({ toolCalls: 513, compactionForgettingRate: 0 })
  })

  test('bounds error identities and read windows even when all reads target one file', () => {
    const error = (seq: number, index: number) => [
      call(seq, `error-${seq}`, 'bash'), result(seq + 1, `error-${seq}`, '', true, { error: { code: `error-${index}` } }),
    ]
    const history = Array.from({ length: 513 }, (_, index) => [
      ...read(index * 4 + 2, 'src/report.ts', 'same line', index), ...error(index * 4 + 4, index),
    ]).flat()
    const analysis = analyzeCot([
      assistant(1, 'Inspect and verify.'), ...history, event(2054, 'context/compact'),
      ...read(2055, 'src/report.ts', 'same line', 0), ...read(2057, 'src/report.ts', 'same line', 512), ...error(2059, 0), ...error(2061, 512),
    ])
    expect(analysis.compactionForgettingRate).toBe(1 / 2)
    expect(analysis.toolCalls).toBe(1030)
    expect(findingsOf(analysis).filter(([kind]) => kind.startsWith('post-compaction-'))).toEqual([
      ['post-compaction-reread', 2058], ['post-compaction-error', 2062],
    ])
  })

  test('tracks rereads of matching native editor ranges through a Paseo overlay', () => {
    const args = { path: 'src/main.ts', command: 'view', view_range: [5, 10] }
    const analysis = analyzeCot([
      assistant(1, 'Inspect src/main.ts.'),
      call(2, 'range', 'str_replace_editor', args), result(3, 'range', 'selected lines'),
      event(4, 'compaction/summary', { compactionId: 'compact-1' }),
      assistant(5, 'Go back to src/main.ts.'),
      event(6, 'subagent/catalog', { mode: 'external', childId: 'ext:claude:child', childCreatedAt: 1 }),
      call(7, 'different', 'str_replace_editor', { ...args, view_range: [1, 2] }), result(8, 'different', 'selected lines'),
      call(9, 'same', 'str_replace_editor', args), result(10, 'same', 'selected lines'),
    ], { cotFidelity: 'plaintext' })
    expect(analysis.planAlignmentRate).toBe(1)
    expect(analysis.compactionForgettingRate).toBe(1 / 2)
    expect(findingsOf(analysis)).toEqual([['post-compaction-reread', 10]])
  })

  test('bounds drill-down rows while preserving full-session metrics and JSON-safe pointers', () => {
    const rows = Object.freeze(Array.from({ length: 330 }, (_, index) => Object.freeze({
      seq: index,
      type: 'assistant/message',
      time: index,
      data: Object.freeze({
        ...(index % 2 === 0 ? { turn: 1 } : {}),
        step: index,
        message: Object.freeze({ content: Object.freeze([Object.freeze(reasoning('Start over.'))]) }),
      }),
    })))
    const analysis = analyzeCot(rows)
    expect(analysis).toMatchObject({ reasoningTokens: 330 * 7, backtrackSignals: 330 })
    expect(analysis.steps).toHaveLength(256)
    expect(analysis.steps[0]?.seq).toBe(74)
    expect(analysis.findings).toHaveLength(64)
    expect(analysis.findings[0]?.seq).toBe(266)
    expect(analysis.findings.at(-1)).toStrictEqual({ kind: 'backtracking', seq: 329, step: 329 })
    expect(JSON.parse(JSON.stringify(analysis))).toStrictEqual(analysis)
    expect(analyzeCot(rows)).toStrictEqual(analysis)
  })
})
