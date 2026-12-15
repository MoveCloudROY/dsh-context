interface SessionIdentity {
  sessionId: string
  title?: string
  source?: string
}

export type AgentBriefTarget =
  | (SessionIdentity & {
    kind: 'session'
    steps?: number
    tokens?: number
    costText?: string
    healthSummary?: string
  })
  | (SessionIdentity & {
    kind: 'finding'
    findingKind: string
    findingLabel: string
    severity?: string
    seq: number
    step?: number
    interactionIndex?: number
    detail?: string
    childSessionId?: string
  })
  | (SessionIdentity & {
    kind: 'step'
    step: number
    seq: number
    totalTokens?: number
    deltaTokens?: number
    cacheHit?: string
    summary?: string
  })
  | {
    kind: 'overview'
    rangeLabel: string
    sourceLabel?: string
    query?: string
    group?: string
    totalSessions?: number
    totalTokensText?: string
    totalCostText?: string
    topSessions: readonly (SessionIdentity & { tokensText?: string; costText?: string })[]
  }

const DEFAULT_LABELS = {
  session: 'Diagnose this session.',
  finding: 'Investigate this finding.',
  step: 'Diagnose this step.',
  overview: 'Audit sessions in this scope.',
  sessionId: 'sessionId',
  childSessionId: 'childSessionId',
  seq: 'seq',
  title: 'Title',
  source: 'Source',
  steps: 'Steps',
  tokens: 'Tokens',
  cost: 'Cost',
  health: 'Health',
  findingLabel: 'Finding',
  findingKind: 'Kind',
  severity: 'Severity',
  stepNumber: 'Step',
  interactionIndex: 'Interaction index',
  detail: 'Detail',
  deltaTokens: 'Token change',
  cacheHit: 'Cache hit rate',
  summary: 'Summary',
  range: 'Range',
  query: 'Query',
  group: 'Group',
  totalSessions: 'Total sessions',
  topSessions: 'Top sessions',
  loadSkill: 'Load',
  compareSessions: 'for comparisons when needed.',
  snapshotOnly: 'Use the snapshot below and say where more evidence is needed.',
  recommendations: 'Summarize likely causes with evidence. Suggest immediate recovery and durable workspace, prompt, or skill improvements.',
}

export type AgentBriefLabels = Partial<Record<keyof typeof DEFAULT_LABELS, string>>

export interface AgentBriefOptions {
  toolsEnabled: boolean
  labels?: Partial<AgentBriefLabels>
  maxChars?: number
}

type BriefFact = [keyof AgentBriefLabels, string | number | undefined]

const DIAGNOSE = '`context_diagnose_session`'
const INSPECT = '`context_inspect_evidence`'
const LIST = '`context_list_sessions`'

function normalize(value: BriefFact[1]): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

export function formatAgentBrief(target: AgentBriefTarget, options: AgentBriefOptions): string {
  const label = (key: keyof AgentBriefLabels) => normalize(options.labels?.[key]) || DEFAULT_LABELS[key]
  const lines = [label(target.kind)]
  const addFacts = (...entries: BriefFact[]): void => {
    const facts = entries.flatMap(([key, value]) => {
      const text = normalize(value)
      return text === '' ? [] : [`${label(key)} ${text}`]
    })
    if (facts.length > 0) lines.push(`- ${facts.join(' · ')}`)
  }

  if (target.kind !== 'overview') {
    const anchors: BriefFact[] = [['sessionId', target.sessionId]]
    if (target.kind !== 'session') anchors.push(['seq', target.seq], ['stepNumber', target.step])
    if (target.kind === 'finding') anchors.push(['childSessionId', target.childSessionId])
    addFacts(...anchors)
  }

  if (options.toolsEnabled) {
    const workflow = target.kind === 'overview'
      ? `${LIST} → ${DIAGNOSE} → ${INSPECT}.`
      : `${DIAGNOSE} → ${INSPECT}. ${LIST} ${label('compareSessions')}`
    lines.push(`${label('loadSkill')} \`dsh-context-diagnose\`. ${workflow}`)
  } else {
    lines.push(label('snapshotOnly'))
  }
  lines.push(label('recommendations'))

  if (target.kind !== 'overview') addFacts(['title', target.title], ['source', target.source])
  switch (target.kind) {
    case 'session':
      addFacts(['steps', target.steps], ['tokens', target.tokens], ['cost', target.costText])
      addFacts(['health', target.healthSummary])
      break
    case 'finding':
      addFacts(['findingLabel', target.findingLabel], ['findingKind', target.findingKind],
        ['severity', target.severity], ['interactionIndex', target.interactionIndex])
      addFacts(['detail', target.detail])
      break
    case 'step':
      addFacts(['tokens', target.totalTokens], ['deltaTokens', target.deltaTokens], ['cacheHit', target.cacheHit])
      addFacts(['summary', target.summary])
      break
    case 'overview':
      addFacts(['range', target.rangeLabel], ['source', target.sourceLabel], ['group', target.group], ['query', target.query])
      addFacts(['totalSessions', target.totalSessions], ['tokens', target.totalTokensText], ['cost', target.totalCostText])
      if (target.topSessions.length > 0) lines.push(label('topSessions'))
      for (const session of target.topSessions.slice(0, 10)) {
        addFacts(['sessionId', session.sessionId], ['title', session.title], ['source', session.source],
          ['tokens', session.tokensText], ['cost', session.costText])
      }
      break
  }

  const requested = options.maxChars ?? 2400
  const maxChars = Number.isNaN(requested) ? 2400 : Math.min(8000, Math.max(256, Math.trunc(requested)))
  const brief = lines.join('\n')
  if (brief.length <= maxChars) return brief
  return `${brief.slice(0, maxChars - 1).replace(/[\uD800-\uDBFF]$/u, '').trimEnd()}…`
}
