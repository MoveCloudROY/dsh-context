import { describe, expect, it } from 'vitest'
import { analyzeSkills } from '../../src/host/analysis/skills'
import { estimateTextTokens, ROLE_OVERHEAD } from '../../src/shared/estimate'

type Event = Parameters<typeof analyzeSkills>[0][number]

const text = (value: string) => [{ type: 'text', text: value }]
const frame = (name: string, body = 'Instructions.') => `<skill_content name="${name}">${body}</skill_content>`
const price = (value: string) => estimateTextTokens(value) + ROLE_OVERHEAD
const event = (seq: number, type: string, data: unknown = {}): Event => ({ seq, type, data })
const response = (seq: number, value = '', step = seq, turn = 1) =>
  event(seq, 'assistant/message', { turn, step, message: { content: text(value) } })
const call = (seq: number, id: string, name: string, args: unknown = '{}') =>
  event(seq, 'tool/call', { callId: id, name, arguments: args })
const result = (seq: number, id: string, content: unknown = [], isError = false) =>
  event(seq, 'tool/result', { message: { source: { kind: 'tool', callId: id }, content, ...(isError ? { isError: true } : {}) } })
const injection = (seq: number, name: string, content: unknown = text('Instructions.')) =>
  event(seq, 'user/message', { id: 'injection-' + name, source: { kind: 'skill-invocation', form: 'instructions', name }, content })
const claudeInstructions = (seq: number, content: string) =>
  event(seq, 'developer/message', { message: { source: { kind: 'plugin', plugin: 'claude' }, content: text(content) } })

function byName(analysis: ReturnType<typeof analyzeSkills>, name: string) {
  const row = analysis.rows.find(candidate => candidate.name === name)
  if (row === undefined) throw new Error('Missing skill ' + name)
  return row
}

describe('skill lifecycle analysis', () => {
  it('prices slash injections for the model steps that actually saw them and resets on compaction', () => {
    const instructions = frame('writer', 'Use tool `write_report` and open references/format.md.')
    const later = frame('writer', 'Use the new instructions.')
    const report = analyzeSkills([
      event(0, 'user/message', { source: { kind: 'user' }, content: text('/writer /unknown') }),
      event(1, 'step/start', { turn: 1, step: 1 }),
      injection(2, 'writer', text(instructions)),
      event(3, 'assistant/attempt', { turn: 1, step: 1, stream: [] }),
      response(4, 'I will use writer and references/format.md.', 1),
      call(5, 'write', 'write_report'),
      result(6, 'write'),
      response(7, 'The report is ready.', 2),
      event(8, 'compaction/summary', { shadowedSeqs: [2] }),
      response(9, 'writer no longer has instructions here.', 3),
      call(10, 'pre-reload', 'read', { path: 'references/format.md' }),
      result(11, 'pre-reload'),
      event(12, 'developer/message', { message: { source: { kind: 'skill-invocation', name: 'writer' }, content: text(later) } }),
      response(13, 'writer.', 4),
      injection(14, 'writer', text(later)),
      event(15, 'context/compact'),
      response(16, '', 5),
      injection(17, 'writer', text(later)),
      response(18, 'Done.', 6),
    ])
    const residence = price(instructions) * 2 + price(later) * 2
    expect(report).toMatchObject({ steps: 6, distinctSkills: 1, loads: 4, reloadsAfterCompaction: 2, residencyTokens: residence })
    expect(report.rows).toEqual([{
      name: 'writer', loadedSeq: 2, loads: 4, reloadsAfterCompaction: 2, skillTokens: price(instructions) + 3 * price(later),
      residencyTokens: residence, actionUses: 1, replyReferences: 2, utilization: 'active', roi: 1 / residence,
      before: { successful: 0, total: 0, rate: null }, after: { successful: 2, total: 2, rate: 1 },
    }])
    expect(report.findings).toEqual([{ kind: 'reload-after-compaction', name: 'writer', loadedSeq: 12 }])
    expect(JSON.parse(JSON.stringify(report))).toStrictEqual(report)
  })

  it('uses names, commands, paths, tools and reply mentions without counting pre-load or catalog text', () => {
    const command = 'Read `checks`.\n\x60\x60\x60bash\nruff check project\n\x60\x60\x60'
    const unused = 'This skill is never used.'
    const referenced = 'It mentions guides/style.md.'
    const report = analyzeSkills([
      call(0, 'pre', 'bash', { command: 'ruff check project' }),
      result(1, 'pre', text('ordinary output'), true),
      event(2, 'user/message', { source: { kind: 'skill-catalog' }, content: text(frame('catalog')) }),
      event(3, 'user/message', { source: { kind: 'user' }, content: text(frame('quoted')) }),
      injection(4, 'style', text(referenced)),
      injection(5, 'code-lint', text(command)),
      injection(6, 'lint', text(unused)),
      event(7, 'assistant/message', { message: { content: [
        null, { type: 'reasoning', text: 'lint' }, { type: 'text', text: 5 }, ...text('I used guides/style.md for code-lint.'),
      ] } }),
      call(8, 'lint-run', 'bash', { command: 'ruff check project' }),
      result(9, 'lint-run', text('[exit code: 0]')),
      call(10, 'wait', 'bash', { command: 'sleep 10' }),
      result(11, 'wait', text('started background job 4')),
      call(12, 'failure', 'bash', { command: 'make check' }),
      result(13, 'failure', [...text('compiler output'), { type: 'text', text: '[exit code: 2]', derived: true }]),
      call(14, 'other', 'bash', { command: 'echo display' }),
      result(15, 'other', text(frame('printed-by-ordinary-tool'))),
      event(16, 'developer/message', { message: { source: { kind: 'plugin', form: 'recall' }, content: text(frame('recalled')) } }),
    ], { sortBy: 'roi' })
    expect(report.rows.map(row => row.name)).toEqual(['code-lint', 'style', 'lint'])
    expect(byName(report, 'style')).toMatchObject({ utilization: 'referenced', actionUses: 0, replyReferences: 1 })
    expect(byName(report, 'lint')).toMatchObject({ utilization: 'unused', roi: 0, actionUses: 0, replyReferences: 0 })
    expect(byName(report, 'code-lint')).toMatchObject({
      utilization: 'active', actionUses: 1, replyReferences: 1,
      before: { successful: 0, total: 1, rate: 0 },
      after: { successful: 2, total: 3, rate: 2 / 3 },
    })
    expect(report.findings).toEqual([{ kind: 'unused', name: 'lint', loadedSeq: 6 }])
  })

  it('recognizes native tool wrappers and Claude Skill results, including later instructions', () => {
    const plugin = 'Base directory for this skill: /claude/plugins/skills/review\nUse the `lint_project` tool.'
    const mismatch = 'Base directory for this skill: /claude/unclaimed'
    const direct = 'Base directory for this skill: /claude/direct/\nOpen forms/summary.md.'
    const wrapped = frame('wrapped')
    const report = analyzeSkills([
      call(0, 'dsh', 'skill', '{"name":"requested"}'),
      result(1, 'dsh', [...text('Notice'), ...text(wrapped)]),
      call(2, 'failed', 'skill', { name: 'failed' }),
      result(3, 'failed', text(frame('failed')), true),
      call(4, 'claude', 'Skill', '{"skill":"plugin:review"}'),
      result(5, 'claude', text('Launching skill: plugin:review')),
      claudeInstructions(6, 'Other metadata.'),
      claudeInstructions(7, mismatch),
      claudeInstructions(8, plugin),
      call(9, 'lint', 'lint_project'),
      result(10, 'lint'),
      call(11, 'claude-inline', 'skill', { skill: 'inline' }),
      result(12, 'claude-inline', 'Use instructions directly.'),
      event(13, 'developer/message', { message: { content: text(frame('anonymous')) } }),
      result(14, 'orphan', text(frame('standalone'))),
      claudeInstructions(15, 'Base directory for this skill: /'),
      claudeInstructions(16, direct),
      response(17, 'Used the inline skill and the direct skill.'),
    ])
    expect(report.rows.map(row => row.name).sort()).toEqual(['anonymous', 'direct', 'inline', 'plugin:review', 'standalone', 'unclaimed', 'wrapped'])
    expect(byName(report, 'wrapped')).toMatchObject({ loadedSeq: 1, skillTokens: price(wrapped), residencyTokens: price(wrapped) })
    expect(byName(report, 'plugin:review')).toMatchObject({ loadedSeq: 5, actionUses: 1, skillTokens: price(plugin), residencyTokens: price(plugin) })
    expect(byName(report, 'unclaimed')).toMatchObject({ loadedSeq: 7, loads: 1, residencyTokens: price(mismatch) })
    expect(byName(report, 'direct')).toMatchObject({ loadedSeq: 16, utilization: 'referenced', skillTokens: price(direct), residencyTokens: price(direct) })
    expect(byName(report, 'inline').utilization).toBe('referenced')
  })

  it('recognizes successful Antigravity reads and literal Codex shell reads', () => {
    const a = 'Use scripts/setup.py for this task.'
    const b = 'Use example.yaml.'
    const c = 'Use the tool `render` and run `prettier --check`.'
    const d = 'Use helpers/report.ts.'
    const report = analyzeSkills([
      call(0, 'antigravity:1:0', 'read', '{"path":"C:\\\\skills\\\\design\\\\SKILL.md"}'),
      result(1, 'antigravity:1:0', text(a)),
      call(2, 'codex', 'bash', { command: "sed -n '1,180p' '/home/user/skills/with a space/SKILL.md'" }),
      result(3, 'codex', [
        ...text('Chunk ID: sample\nWall time: 0.001 seconds\nProcess exited with code 0\nFinal output:\n' + b),
        { type: 'text', text: '[exit code: 0]', derived: true },
      ]),
      call(4, 'cwd', 'exec_command', { cmd: 'cat "SKILL.md"', workdir: '/home/user/format' }),
      result(5, 'cwd', text(c)),
      call(6, 'failed', 'bash', { command: 'cat .agents/skills/failed/SKILL.md' }),
      result(7, 'failed', text('[exit code: 1]')),
      call(8, 'missing', 'view_file', { Path: '/home/user/missing/SKILL.md' }),
      result(9, 'missing', [], true),
      call(10, 'not-read', 'write', { path: '/home/user/no-load/SKILL.md' }),
      result(11, 'not-read', text('Saved')),
      call(12, 'echo', 'bash', { command: 'echo .agents/skills/no-load/SKILL.md' }),
      result(13, 'echo', text('.agents/skills/no-load/SKILL.md')),
      call(14, 'bad-dir', 'read_file', { Path: '../SKILL.md' }),
      result(15, 'bad-dir', text('Read the file')),
      call(16, 'bare', 'shell_command', { command: 'cat SKILL.md' }),
      result(17, 'bare', text('Read the file')),
      call(18, 'render', 'render'),
      call(19, 'use-path', 'read', { path: 'C:\\skills\\design\\scripts\\setup.py' }),
      call(20, 'use-detail', 'pwsh', { command: 'Get-Content example.yaml' }),
      call(21, 'use-inline', 'bash', { command: 'prettier --check' }),
      call(22, 'antigravity:view', 'view_file', { AbsolutePath: '/workspace/skills/inspect/SKILL.md' }),
      result(23, 'antigravity:view', text(d)),
      call(24, 'antigravity:helper', 'view_file', { AbsolutePath: '/workspace/skills/inspect/helpers/report.ts' }),
      response(25),
    ])
    expect(report.distinctSkills).toBe(4)
    expect(byName(report, 'design')).toMatchObject({ residencyTokens: price(a), actionUses: 1 })
    expect(byName(report, 'with a space')).toMatchObject({ residencyTokens: price(b), actionUses: 1 })
    expect(byName(report, 'format')).toMatchObject({ residencyTokens: price(c), actionUses: 2 })
    expect(byName(report, 'inspect')).toMatchObject({ loadedSeq: 23, residencyTokens: price(d), actionUses: 1 })
  })

  it('uses specific commands and paths as evidence while ignoring common shell programs', () => {
    const notes = ['```shell', 'ls', 'bash', 'node helpers/report.js', '```', 'Run `git log`.'].join('\n')
    const report = analyzeSkills([
      injection(0, 'reporting', text(notes)),
      injection(1, 'linting', text('Run `ruff check`.')),
      injection(2, 'searching', text('Use tool `grep`.')),
      response(3, 'I ran ls, bash, git and node.'),
      call(4, 'routine', 'bash', { command: 'ls && git status && node --version' }),
      call(5, 'check', 'bash', { command: 'ruff check' }),
      call(6, 'explicit', 'grep'),
      response(7, 'The file helpers/report.js is ready.'),
    ])
    expect(byName(report, 'reporting')).toMatchObject({ utilization: 'referenced', actionUses: 0, replyReferences: 1 })
    expect(byName(report, 'linting')).toMatchObject({ utilization: 'active', actionUses: 1 })
    expect(byName(report, 'searching')).toMatchObject({ utilization: 'active', actionUses: 1 })
  })

  it('charges PTC instructions only where a parent result publishes them', () => {
    const code = frame('program', 'Use tool `run_checks`.')
    const hidden = frame('hidden')
    const dispatch = (seq: number, type: string, rootCallId: string, subCallId: string, name: string, data: object = {}) =>
      event(seq, type, { rootCallId, subCallId, name, ...data })
    const report = analyzeSkills([
      call(0, 'run', 'run_code'),
      dispatch(1, 'tool/ptc-dispatch-start', 'run', 'load', 'skill'),
      dispatch(2, 'tool/ptc-dispatch', 'run', 'load', 'skill', { arguments: { name: 'program' }, content: text(code) }),
      dispatch(3, 'tool/ptc-dispatch', 'run', 'hidden-load', 'skill', { arguments: '{"name":"hidden"}', content: text(hidden) }),
      dispatch(4, 'tool/ptc-dispatch-start', 'run', 'check', 'run_checks'),
      dispatch(5, 'tool/ptc-dispatch', 'run', 'check', 'run_checks'),
      dispatch(6, 'tool/ptc-dispatch', 'other', 'wrong-scope', 'run_checks', { isError: true }),
      dispatch(7, 'tool/ptc-dispatch', 'run', 'bad', 'skill', { arguments: { name: 'fail' }, isError: true }),
      dispatch(8, 'tool/ptc-dispatch', 'run', 'nameless', 'skill'),
      response(9, 'program and hidden'),
      result(10, 'run', text('Program printed:\n' + code + '\n' + frame('other')), true),
      response(11, 'The program skill is in context.'),
      dispatch(12, 'tool/ptc-dispatch', 'run', 'later', 'run_checks'),
      event(13, 'tool/ptc-dispatch', { name: 'skill', arguments: { name: 'unpaired' } }),
      call(14, 'unprinted', 'run_code'),
      event(15, 'tool/ptc-dispatch-start', { name: 'skill', parentCallId: 'unprinted' }),
      event(16, 'tool/ptc-dispatch', { name: 'skill', parentCallId: 'unprinted', content: text(hidden) }),
      result(17, 'unprinted', text('No skill text printed.')),
    ])
    expect(report.distinctSkills).toBe(3)
    expect(byName(report, 'program')).toMatchObject({
      loadedSeq: 2, loads: 1, actionUses: 2, replyReferences: 1,
      skillTokens: price(code), residencyTokens: price(code), after: { successful: 2, total: 3, rate: 2 / 3 },
    })
    expect(byName(report, 'hidden')).toMatchObject({ loadedSeq: 3, loads: 2, actionUses: 0, replyReferences: 0, skillTokens: 2 * price(hidden), residencyTokens: 0, roi: null })
    expect(byName(report, 'unpaired')).toMatchObject({ skillTokens: 0, residencyTokens: 0 })
  })

  it('accounts separately for duplicate loads, prune replacements and unrelated Paseo topology', () => {
    const body = text('Checklist')
    const report = analyzeSkills([
      event(0, 'subagent/catalog', { version: 3, childId: 'peer', name: 'checklist', mode: 'external' }),
      injection(1, 'checklist', body),
      injection(2, 'checklist', body),
      response(3),
      event(4, 'compaction/prune', { shadowedSeqs: [1, 999, null] }),
      call(5, 'paseo', 'bash', { command: 'paseo send peer "review checklist"' }),
      result(6, 'paseo', text('sent')),
      response(7, 'checklist'),
      { ...result(8, 'prune'), surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 } },
      { ...result(9, 'wrong-range'), surfaceOp: { op: 'replace', startSeq: 2, endSeq: 5 } },
      response(10, 'checklist'),
      event(11, 'turn/end'),
      response(12, 'checklist', 10),
    ])
    expect(report).toMatchObject({ steps: 4, distinctSkills: 1, loads: 2, reloadsAfterCompaction: 0, residencyTokens: 3 * price('Checklist') })
    expect(report.rows[0]).toMatchObject({ actionUses: 0, replyReferences: 1, utilization: 'referenced' })
  })

  it('computes full session totals while bounding both ordered outputs', () => {
    const events = Object.freeze(Array.from({ length: 400 }, (_, seq) =>
      Object.freeze(injection(seq, 'skill-' + seq, text('Simple')))).concat(
      Object.freeze(event(400, 'compaction/summary')), Object.freeze(injection(401, 'skill-399', text('more text'.repeat(50)))),
      Object.freeze(response(402)),
    ))
    const report = analyzeSkills(events, { maxRows: 2.9, maxFindings: 1 })
    expect(report).toMatchObject({ distinctSkills: 400, loads: 401, reloadsAfterCompaction: 1, residencyTokens: price('more text'.repeat(50)) })
    expect(report.rows.map(row => row.name)).toEqual(['skill-399', 'skill-0'])
    expect(report.findings).toEqual([{ kind: 'unused', name: 'skill-399', loadedSeq: 399 }])
    expect(analyzeSkills(events).rows).toHaveLength(256)
    expect(analyzeSkills(events, { maxRows: Infinity, maxFindings: -1 }).rows).toHaveLength(256)
    expect(analyzeSkills(events, { maxRows: 900, maxFindings: 0 })).toMatchObject({ findings: [] })
    expect(analyzeSkills(events, { maxRows: 900 }).rows).toHaveLength(256)
    expect(analyzeSkills([...events.slice(0, 400), response(400)]).findings).toHaveLength(64)
    expect(analyzeSkills([injection(0, 'free', []), injection(1, 'unused'), response(2)], { sortBy: 'roi' }).rows.map(row => row.name))
      .toEqual(['unused', 'free'])
  })

  it('retires both bounds and all interior exposures within a replacement range', () => {
    const range = { op: 'replace', startSeq: 1, endSeq: 3 }
    const report = analyzeSkills([
      injection(0, 'earlier'),
      injection(1, 'start'),
      injection(2, 'middle'),
      injection(3, 'end'),
      injection(4, 'later'),
      response(5),
      { ...event(6, 'developer/message', { message: null }), surfaceOp: range },
      response(7),
      { ...event(8, 'user/message', { source: { kind: 'user' }, content: text('Replacement') }), surfaceOp: range },
      response(9, 'earlier start middle end later'),
    ])
    const cost = price('Instructions.')
    expect(report).toMatchObject({ loads: 5, steps: 3, residencyTokens: cost * 12 })
    for (const name of ['start', 'middle', 'end']) {
      expect(byName(report, name)).toMatchObject({ residencyTokens: cost * 2, replyReferences: 0 })
    }
    for (const name of ['earlier', 'later']) {
      expect(byName(report, name)).toMatchObject({ residencyTokens: cost * 3, replyReferences: 1 })
    }
  })

  it('evicts the oldest pending calls and Claude acknowledgements without dropping completed loads', () => {
    const events: Event[] = [call(0, 'old', 'skill', { name: 'old' })]
    for (let index = 0; index <= 512; index++) {
      events.push(call(events.length, 'waiting-' + index, 'read'))
    }
    events.push(result(events.length, 'old', text('Unpaired.')))
    for (let index = 0; index <= 512; index++) {
      const name = 'plugin:review-' + index
      events.push(call(events.length, name, 'Skill', { skill: name }))
      events.push(result(events.length, name, text('Launching skill: ' + name)))
    }
    events.push(claudeInstructions(events.length, 'Base directory for this skill: /plugins/review-0'))
    events.push(claudeInstructions(events.length, 'Base directory for this skill: /plugins/review-512'))
    events.push(response(events.length))
    const report = analyzeSkills(events)
    expect(report).toMatchObject({ distinctSkills: 514, loads: 514 })
    expect(byName(report, 'review-0')).toMatchObject({ loads: 1, utilization: 'unused' })
    expect(byName(report, 'plugin:review-0')).toMatchObject({ loads: 1, residencyTokens: 0 })
    expect(byName(report, 'plugin:review-512')).toMatchObject({ loads: 1, residencyTokens: price('Base directory for this skill: /plugins/review-512') })
  })

  it('bounds pending PTC start ids, roots and skills per root', () => {
    const events: Event[] = []
    for (let index = 0; index <= 512; index++) {
      const rootCallId = 'run-' + index
      events.push(event(events.length, 'tool/ptc-dispatch-start', { name: 'skill', rootCallId, subCallId: 'load-' + index }))
      events.push(event(events.length, 'tool/ptc-dispatch', { name: 'skill', rootCallId, arguments: { name: 'shared' } }))
    }
    events.push(event(events.length, 'tool/ptc-dispatch', { name: 'shared', rootCallId: 'run-0' }))
    events.push(event(events.length, 'tool/ptc-dispatch', { name: 'shared', rootCallId: 'run-512' }))
    for (let index = 0; index <= 512; index++) {
      events.push(event(events.length, 'tool/ptc-dispatch', { name: 'skill', rootCallId: 'many', arguments: { name: 'nested-' + index } }))
    }
    events.push(event(events.length, 'tool/ptc-dispatch', { name: 'nested-0', rootCallId: 'many' }))
    events.push(event(events.length, 'tool/ptc-dispatch', { name: 'nested-512', rootCallId: 'many' }))
    const report = analyzeSkills(events)
    expect(report).toMatchObject({ distinctSkills: 514, loads: 1026 })
    expect(byName(report, 'shared')).toMatchObject({ loads: 513, actionUses: 1 })
    expect(byName(report, 'nested-0').actionUses).toBe(0)
    expect(analyzeSkills(events.slice(-513)).distinctSkills).toBe(511)
  })

  it('ignores absent, malformed and throwing records without emitting undefined values', () => {
    const broken: Event = { type: 'tool/result', seq: 9, get data() { throw new Error('Broken event') } }
    const malformed = [
      event(-1, 'user/message'), event(NaN, 'user/message'), event(0, 'assistant/message', null),
      event(1, 'assistant/attempt', { stream: 4 }), event(2, 'compaction/prune', false),
      event(3, 'developer/message', []), event(4, 'tool/call', { name: 5 }), event(5, 'tool/call', { name: 'read' }),
      event(6, 'tool/result', { message: [] }), event(7, 'tool/result', { message: { content: {} } }),
      event(8, 'developer/message', { message: { source: { kind: 'skill-invocation', name: 5 }, content: text(frame(' ')) } }),
      broken,
      call(10, 'unknown', 'skill', '[malformed'), result(11, 'unknown'), call(12, 'empty', 'skill', '{"name":"empty"}'),
      result(13, 'empty', '', true),
      call(14, 'missing-command', 'bash'),
    ]
    const empty = { steps: 0, distinctSkills: 0, loads: 0, reloadsAfterCompaction: 0, skillTokens: 0, residencyTokens: 0, rows: [], findings: [] }
    expect(analyzeSkills([])).toEqual(empty)
    expect(analyzeSkills(malformed)).toEqual(empty)
    expect(JSON.parse(JSON.stringify(analyzeSkills(malformed)))).toStrictEqual(empty)
  })

  it('tracks multiple skill instructions attached to the same surface event', () => {
    const one = frame('one')
    const two = frame('two')
    const report = analyzeSkills([
      event(0, 'developer/message', { message: { content: text(one + '\n' + two) } }),
      response(1),
      event(2, 'compaction/prune', { shadowedSeqs: [0] }),
      response(3, 'Skills one and two were removed.'),
    ])
    expect(report).toMatchObject({ steps: 2, loads: 2, residencyTokens: price(one) + price(two) })
    expect(report.rows.map(row => row.replyReferences)).toEqual([0, 0])
  })
})
