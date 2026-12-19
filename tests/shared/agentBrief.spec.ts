import { expect, test } from 'vitest'
import { formatAgentBrief, quoteSummaryOf, type AgentBriefTarget } from '../../src/shared/agentBrief'

const session = {
  kind: 'session',
  sessionId: 'ext:codex@remote:session-42',
  title: '  Index\t rebuild\r\n and verification  ',
  source: 'Codex',
  steps: 0,
  tokens: 84640,
  costText: '$1.20',
  healthSummary: '  Repeated   reads  ',
} as const

const finding = {
  kind: 'finding',
  sessionId: 'parent-42',
  findingKind: 'review-loop',
  findingLabel: 'Repeated review',
  severity: 'high',
  seq: 70,
  step: 4,
  interactionIndex: 0,
  detail: 'The child was sent back twice.',
  childSessionId: 'child-21',
} as const

const step = {
  kind: 'step',
  sessionId: 'native-42',
  step: 0,
  seq: 0,
  totalTokens: 2500,
  deltaTokens: -1000,
  cacheHit: '73%',
  summary: 'The step compacted the session.',
} as const

const overview = {
  kind: 'overview',
  rangeLabel: 'Last 30 days',
  sourceLabel: 'All sources',
  query: '  parser\t tests ',
  group: 'Workspace',
  totalSessions: 12,
  totalTokensText: '150k',
  totalCostText: '$4.90',
  topSessions: Array.from({ length: 12 }, (_, index) => ({ sessionId: `entry-${index + 1}` })),
} satisfies AgentBriefTarget

const scenarios = [
  { target: session, facts: [
    'sessionId ext:codex@remote:session-42', 'Title Index rebuild and verification', 'Source Codex',
    'Steps 0', 'Tokens 84640', 'Cost $1.20', 'Health Repeated reads',
  ] },
  { target: finding, facts: [
    'sessionId parent-42', 'seq 70', 'Step 4', 'childSessionId child-21', 'Kind review-loop',
    'Finding Repeated review', 'Severity high', 'Interaction index 0', 'Detail The child was sent back twice.',
  ] },
  { target: step, facts: [
    'sessionId native-42', 'seq 0', 'Step 0', 'Tokens 2500', 'Token change -1000',
    'Cache hit rate 73%', 'Summary The step compacted the session.',
  ] },
  { target: overview, facts: [
    'Range Last 30 days', 'Source All sources', 'Group Workspace', 'Query parser tests',
    'Total sessions 12', 'Tokens 150k', 'Cost $4.90', 'sessionId entry-1\n', 'sessionId entry-10',
  ] },
]

test.each(scenarios)('formats the $target.kind brief with and without tools', ({ target, facts }) => {
  const enabled = formatAgentBrief(target, { toolsEnabled: true })
  const disabled = formatAgentBrief(target, { toolsEnabled: false })

  for (const fact of facts) {
    expect(enabled).toContain(fact)
    expect(disabled).toContain(fact)
  }
  for (const brief of [enabled, disabled]) {
    expect(brief).toContain('immediate recovery and durable workspace, prompt, or skill improvements')
    expect(brief).toBe(brief.trim())
    expect(brief).not.toMatch(/\r|\t|undefined/)
  }
  expect(enabled).toContain('`dsh-context-diagnose`')
  expect(enabled).toContain('`context_diagnose_session` → `context_inspect_evidence`')
  expect(enabled).toContain('`context_list_sessions`')
  expect(disabled).toContain('Use the snapshot below and say where more evidence is needed.')
  expect(disabled).not.toMatch(/context_(?:list_sessions|diagnose_session|inspect_evidence)|dsh-context-diagnose/)
})

test('discovers sessions first and preserves the order and totals of the overview snapshot', () => {
  const topSessions = [
    { sessionId: 'first', title: 'First session', source: 'dsh', tokensText: '40k', costText: '$0.03' },
    ...overview.topSessions,
  ]
  const brief = formatAgentBrief({ ...overview, topSessions }, { toolsEnabled: true })

  expect(brief).toContain('`context_list_sessions` → `context_diagnose_session` → `context_inspect_evidence`')
  expect(brief).toContain('- sessionId first · Title First session · Source dsh · Tokens 40k · Cost $0.03\n- sessionId entry-1\n')
  expect(brief.match(/^- sessionId /gm)).toHaveLength(10)
  expect(brief).toContain('- sessionId entry-9')
  expect(brief).not.toContain('- sessionId entry-10')
  expect(brief).toContain('Total sessions 12')
})

test('honors partial localized labels and omits unavailable facts', () => {
  const brief = formatAgentBrief({ kind: 'session', sessionId: 'id-4', title: ' \n ' }, {
    toolsEnabled: false,
    labels: { session: '  Review\tthis session. ', sessionId: 'Target ID', recommendations: '  ' },
  })

  expect(brief).toBe([
    'Review this session.',
    '- Target ID id-4',
    'Use the snapshot below and say where more evidence is needed.',
    'Summarize likely causes with evidence. Suggest immediate recovery and durable workspace, prompt, or skill improvements.',
  ].join('\n'))
  expect(formatAgentBrief({ kind: 'overview', rangeLabel: 'Today', topSessions: [] }, { toolsEnabled: false }))
    .not.toContain('Top sessions')
})

test.each([
  [undefined, 2400],
  [NaN, 2400],
  [-1, 256],
  [300.9, 300],
  [9000, 8000],
  [Infinity, 8000],
])('clamps the requested character ceiling %s to %i', (maxChars, expected) => {
  const target = { ...finding, detail: 'x'.repeat(9000) }
  const brief = formatAgentBrief(target, { toolsEnabled: true, ...(maxChars === undefined ? {} : { maxChars }) })

  expect(brief.length).toBeLessThanOrEqual(expected)
  expect(brief.length).toBeGreaterThanOrEqual(expected - 1)
  expect(brief).toContain('sessionId parent-42 · seq 70 · Step 4 · childSessionId child-21')
  expect(brief).toContain('`context_inspect_evidence`')
  expect(brief).toMatch(/…$/)
})

test('keeps complete Unicode characters at the cutoff', () => {
  const target = { ...session, healthSummary: 'x'.repeat(250) }
  const options = { toolsEnabled: false }
  const prefix = formatAgentBrief(target, options)
  expect(formatAgentBrief({ ...target, healthSummary: `${target.healthSummary}\u{1F680}tail` }, {
    ...options,
    maxChars: prefix.length + 2,
  })).toBe(`${prefix}…`)
})

test('keeps the discovery workflow before a clipped overview query', () => {
  const brief = formatAgentBrief({ ...overview, query: 'x'.repeat(9000) }, { toolsEnabled: true, maxChars: 350 })

  expect(brief).toContain('`context_list_sessions` → `context_diagnose_session` → `context_inspect_evidence`')
  expect(brief).toContain('Range Last 30 days')
  expect(brief).toMatch(/…$/)
})

test('builds compact localized quote summaries for every target kind', () => {
  expect(quoteSummaryOf(finding)).toEqual({
    label: 'Finding',
    title: 'Repeated review · Step 4',
    detail: 'parent-42 · high',
    body: 'The child was sent back twice.',
  })
  expect(quoteSummaryOf({
    kind: 'finding',
    sessionId: 'parent-42',
    title: 'Build fix',
    findingKind: 'rework-loop',
    findingLabel: '',
    seq: 9,
  })).toEqual({
    label: 'Finding',
    title: 'seq 9',
    detail: 'Build fix',
    body: 'Kind rework-loop · seq 9',
  })
  expect(quoteSummaryOf({
    kind: 'finding',
    sessionId: '',
    findingKind: 'rework-loop',
    findingLabel: '',
    seq: 9,
  }, { seq: ' ', findingLabel: 'Issue' })).toEqual({
    label: 'Issue',
    title: 'seq 9',
    body: 'Kind rework-loop · seq 9',
  })
  expect(quoteSummaryOf(step)).toEqual({
    label: 'Step 0',
    title: 'native-42 · seq 0',
    detail: 'Tokens 2500 · Token change -1000 · Cache hit rate 73%',
    body: 'The step compacted the session.',
  })
  expect(quoteSummaryOf({ kind: 'step', sessionId: 'native-42', title: 'Run tests', step: 3, seq: 8 })).toEqual({
    label: 'Step 3',
    title: 'Run tests · seq 8',
    body: 'Step 3 · seq 8',
  })
  expect(quoteSummaryOf({ kind: 'step', sessionId: 'native-42', step: 3, seq: 8, totalTokens: 500 })).toEqual({
    label: 'Step 3',
    title: 'native-42 · seq 8',
    detail: 'Tokens 500',
    body: 'Tokens 500',
  })
  expect(quoteSummaryOf(session)).toEqual({
    label: 'Session',
    title: 'Index rebuild and verification',
    detail: 'Codex · Steps 0 · Tokens 84640 · $1.20',
    body: 'Repeated reads',
  })
  expect(quoteSummaryOf({ kind: 'session', sessionId: 'bare-session' }, { quoteSession: 'Chat' })).toEqual({
    label: 'Chat',
    title: 'bare-session',
    body: 'bare-session',
  })
  expect(quoteSummaryOf({ kind: 'session', sessionId: 's-2', source: 'dsh' })).toEqual({
    label: 'Session',
    title: 's-2',
    detail: 'dsh',
    body: 'dsh',
  })
  expect(quoteSummaryOf(overview)).toEqual({
    label: 'Overview',
    title: 'Last 30 days · All sources',
    detail: 'Workspace · parser tests · Total sessions 12',
    body: 'Tokens 150k · Cost $4.90',
  })
  expect(quoteSummaryOf({ kind: 'overview', rangeLabel: '', topSessions: [] })).toEqual({
    label: 'Overview',
    title: 'Audit sessions in this scope.',
    body: 'Audit sessions in this scope.',
  })
  const long = quoteSummaryOf({
    kind: 'finding',
    sessionId: 'parent',
    findingKind: 'loop',
    findingLabel: 'A'.repeat(120),
    seq: 1,
    detail: 'B'.repeat(220),
    severity: 'C'.repeat(150),
  }, { findingLabel: 'L'.repeat(40) })
  expect(long.label.length).toBeLessThanOrEqual(24)
  expect(long.title.length).toBeLessThanOrEqual(100)
  expect(long.detail!.length).toBeLessThanOrEqual(120)
  expect(long.body.length).toBeLessThanOrEqual(180)
  expect(long.body).toMatch(/…$/)
})
