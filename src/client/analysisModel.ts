import type {
  CotAnalysis, CotFinding, DelegationAnalysis, DelegationBranch,
  SemanticAiResponse, SemanticCategory, SemanticsAnalysis, SemanticStep,
  TaskFlowAnalysis, TaskFlowFinding,
} from '../shared/analysis'
import type { Translate } from './i18n'

export type SemanticLensMode = 'preset' | 'rules' | 'ai'
export type FindingSeverity = 'high' | 'rework' | 'low'
export type FleetFilter = 'all' | 'repeat' | 'waste' | 'failed'
export type FleetSort = 'waste' | 'tokens' | 'duration' | 'repeat'
export type HealthTone = 'ok' | 'warn' | 'bad'

export interface SemanticRuleBucket {
  id: string
  label: string
  match: string
  color: string
}

export interface SemanticDisplayCategory {
  id: string
  label: string
  color: string
  tokens: number
  reasoningTokens: number
  steps: number
  share: number
  description?: string
}

export interface SemanticDisplayInteraction {
  index: number
  seq: number
  startSeq: number
  endSeq: number
  prompt: string
  intent: string
  categoryId: string
  categoryLabel: string
  color: string
  tokens: number
  reasoningTokens: number
  steps: number
  errors: number
  share: number
  reason?: string
}

export interface SemanticDisplayStep {
  seq: number
  step?: number
  interactionIndex: number
  categoryId: string
  categoryLabel: string
  color: string
  tokens: number
  reasoningTokens: number
  errors: number
  tools: readonly string[]
  snippet?: string
  errorSnippet?: string
  reason?: string
}

export interface SemanticProjection {
  categories: SemanticDisplayCategory[]
  interactions: SemanticDisplayInteraction[]
  steps: SemanticDisplayStep[]
}

export interface EnrichedFinding {
  key: string
  source: 'cot' | 'taskFlow'
  kind: string
  severity: FindingSeverity
  seq: number
  step?: number
  interactionIndex?: number
  reasoningTokens?: number
  repeatRate?: number | null
  snippet?: string
  errorSnippet?: string
  tools: readonly string[]
  detail?: string
}

export interface FindingGroup {
  kind: string
  severity: FindingSeverity
  items: EnrichedFinding[]
}

export interface GanttBar {
  branch: DelegationBranch
  index: number
  lane: number
  startPct: number
  widthPct: number
  tone: 'good' | 'warn' | 'bad'
}

export interface GanttGap {
  startPct: number
  widthPct: number
  durationMs: number
}

export interface StageShare {
  phase: 'explore' | 'plan' | 'implement' | 'verify' | 'fix' | 'deliver'
  value: number
  share: number
  color: string
}

export interface PulseBar {
  seq: number
  step?: number
  interactionIndex: number
  categoryLabel: string
  color: string
  metric: number
  reasoningTokens: number
  errors: number
  compact: boolean
}

export function buildPulseBars(
  steps: readonly SemanticDisplayStep[],
  compactions: readonly number[],
  maxBars = 64,
): PulseBar[] {
  if (steps.length === 0) return []
  const hasReasoning = steps.some(s => s.reasoningTokens > 0)
  const metricOf = (s: SemanticDisplayStep): number => (hasReasoning ? s.reasoningTokens : s.tokens)
  const compactAt = new Set<number>()
  for (const seq of compactions) {
    const idx = steps.findIndex(s => s.seq >= seq)
    if (idx >= 0) compactAt.add(idx)
  }

  if (steps.length <= maxBars) {
    return steps.map((s, i) => ({
      seq: s.seq,
      ...(s.step === undefined ? {} : { step: s.step }),
      interactionIndex: s.interactionIndex,
      categoryLabel: s.categoryLabel,
      color: s.color,
      metric: metricOf(s),
      reasoningTokens: s.reasoningTokens,
      errors: s.errors,
      compact: compactAt.has(i),
    }))
  }

  const out: PulseBar[] = []
  for (let b = 0; b < maxBars; b++) {
    const start = Math.floor((b * steps.length) / maxBars)
    const end = Math.max(start + 1, Math.floor(((b + 1) * steps.length) / maxBars))
    let peak = steps[start]
    let peakMetric = metricOf(peak)
    let compact = false
    for (let i = start; i < end && i < steps.length; i++) {
      const s = steps[i]
      const m = metricOf(s)
      if (compactAt.has(i)) compact = true
      if (s.errors > peak.errors || (s.errors === peak.errors && m > peakMetric)) {
        peak = s
        peakMetric = m
      }
    }
    out.push({
      seq: peak.seq,
      ...(peak.step === undefined ? {} : { step: peak.step }),
      interactionIndex: peak.interactionIndex,
      categoryLabel: peak.categoryLabel,
      color: peak.color,
      metric: peakMetric,
      reasoningTokens: peak.reasoningTokens,
      errors: peak.errors,
      compact,
    })
  }
  return out
}

export const PRESET_COLORS: Record<SemanticCategory, string> = {
  progress: '#0d9488',
  rework: '#d97706',
  explore: '#2563eb',
  waste: '#dc2626',
}

export const RULE_PALETTE = ['#0d9488', '#d97706', '#2563eb', '#dc2626', '#7c3aed', '#0891b2', '#65a30d', '#db2777']
const OTHER_COLOR = '#64748b'
const RULES_STORAGE_KEY = 'dsh-context.semanticRules.v1'
const MAX_RULES = 8

export const STAGE_COLORS: Record<StageShare['phase'], string> = {
  explore: '#3b82f6',
  plan: '#6366f1',
  implement: '#0d9488',
  verify: '#22c55e',
  fix: '#f59e0b',
  deliver: '#64748b',
}

export function loadSavedRules(): SemanticRuleBucket[] {
  try {
    const raw = globalThis.localStorage.getItem(RULES_STORAGE_KEY)
    if (raw === null || raw === '') return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const out: SemanticRuleBucket[] = []
    for (const item of parsed) {
      if (out.length >= MAX_RULES || typeof item !== 'object' || item === null) continue
      const row = item as Record<string, unknown>
      if (typeof row.id !== 'string' || typeof row.label !== 'string' || typeof row.match !== 'string') continue
      const label = row.label.trim().slice(0, 28)
      const match = row.match.trim().slice(0, 120)
      if (label === '' || match === '') continue
      const color = typeof row.color === 'string' && row.color !== '' ? row.color : RULE_PALETTE[out.length % RULE_PALETTE.length]
      out.push({ id: row.id.slice(0, 32), label, match, color })
    }
    return out
  } catch {
    return []
  }
}

export function saveRules(rules: readonly SemanticRuleBucket[]): void {
  try {
    globalThis.localStorage.setItem(RULES_STORAGE_KEY, JSON.stringify(rules.slice(0, MAX_RULES)))
  } catch {
    return
  }
}

function termsOf(match: string): string[] {
  return match
    .split(/[,，;\n|]+/u)
    .map(part => part.trim().toLowerCase())
    .filter(part => part.length > 0)
}

function matchesRule(haystack: string, terms: readonly string[]): boolean {
  for (const term of terms) if (haystack.includes(term)) return true
  return false
}

export function projectPresetSemantics(semantics: SemanticsAnalysis, t: Translate): SemanticProjection {
  const order: SemanticCategory[] = ['progress', 'rework', 'explore', 'waste']
  const categories: SemanticDisplayCategory[] = order.map(id => ({
    id,
    label: t(`analysis.sem.cat.${id}`),
    color: PRESET_COLORS[id],
    ...semantics.categories[id],
  }))
  const interactions: SemanticDisplayInteraction[] = semantics.interactions.map(item => ({
    index: item.index,
    seq: item.seq,
    startSeq: item.startSeq,
    endSeq: item.endSeq,
    prompt: item.prompt,
    intent: t(`analysis.sem.intent.${item.intent}`),
    categoryId: item.category,
    categoryLabel: t(`analysis.sem.cat.${item.category}`),
    color: PRESET_COLORS[item.category],
    tokens: item.tokens,
    reasoningTokens: item.reasoningTokens,
    steps: item.steps,
    errors: item.errors,
    share: item.share,
  }))
  const steps: SemanticDisplayStep[] = semantics.steps.map(step => ({
    seq: step.seq,
    ...(step.step === undefined ? {} : { step: step.step }),
    interactionIndex: step.interactionIndex,
    categoryId: step.category,
    categoryLabel: t(`analysis.sem.cat.${step.category}`),
    color: PRESET_COLORS[step.category],
    tokens: step.tokens,
    reasoningTokens: step.reasoningTokens,
    errors: step.errors,
    tools: step.tools,
    ...(step.snippet === undefined ? {} : { snippet: step.snippet }),
    ...(step.errorSnippet === undefined ? {} : { errorSnippet: step.errorSnippet }),
  }))
  return { categories, interactions, steps }
}

export function projectRuleSemantics(
  semantics: SemanticsAnalysis,
  rules: readonly SemanticRuleBucket[],
  t: Translate,
): SemanticProjection {
  const compiled = rules
    .map((rule, index) => ({
      id: rule.id,
      label: rule.label,
      color: rule.color || RULE_PALETTE[index % RULE_PALETTE.length],
      terms: termsOf(rule.match),
    }))
    .filter(rule => rule.terms.length > 0 && rule.label.trim() !== '')
  if (compiled.length === 0) return projectPresetSemantics(semantics, t)

  const buckets = new Map<string, SemanticDisplayCategory>()
  for (const rule of compiled) {
    buckets.set(rule.id, { id: rule.id, label: rule.label, color: rule.color, tokens: 0, reasoningTokens: 0, steps: 0, share: 0 })
  }
  const otherLabel = t('analysis.sem.other')
  const otherBucket: SemanticDisplayCategory = {
    id: 'other',
    label: otherLabel,
    color: OTHER_COLOR,
    tokens: 0,
    reasoningTokens: 0,
    steps: 0,
    share: 0,
  }

  const pickRule = (haystack: string) => {
    const lower = haystack.toLowerCase()
    for (const rule of compiled) if (matchesRule(lower, rule.terms)) return rule
    return null
  }

  const interactionRule = new Map<number, { id: string; label: string; color: string }>()
  const interactions: SemanticDisplayInteraction[] = semantics.interactions.map((item) => {
    const hay = [item.prompt, ...item.tools, ...item.paths].join(' ')
    const hit = pickRule(hay)
    const assigned = hit === null ? { id: 'other', label: otherLabel, color: OTHER_COLOR } : hit
    interactionRule.set(item.index, assigned)
    return {
      index: item.index,
      seq: item.seq,
      startSeq: item.startSeq,
      endSeq: item.endSeq,
      prompt: item.prompt,
      intent: assigned.label,
      categoryId: assigned.id,
      categoryLabel: assigned.label,
      color: assigned.color,
      tokens: item.tokens,
      reasoningTokens: item.reasoningTokens,
      steps: item.steps,
      errors: item.errors,
      share: item.share,
    }
  })

  const steps: SemanticDisplayStep[] = semantics.steps.map((step) => {
    const hay = [step.snippet ?? '', step.errorSnippet ?? '', ...step.tools, ...step.paths].join(' ')
    const hit = pickRule(hay)
    const assigned = hit ?? interactionRule.get(step.interactionIndex) ?? { id: 'other', label: otherLabel, color: OTHER_COLOR }
    return {
      seq: step.seq,
      ...(step.step === undefined ? {} : { step: step.step }),
      interactionIndex: step.interactionIndex,
      categoryId: assigned.id,
      categoryLabel: assigned.label,
      color: assigned.color,
      tokens: step.tokens,
      reasoningTokens: step.reasoningTokens,
      errors: step.errors,
      tools: step.tools,
      ...(step.snippet === undefined ? {} : { snippet: step.snippet }),
      ...(step.errorSnippet === undefined ? {} : { errorSnippet: step.errorSnippet }),
    }
  })

  let totalTokens = 0
  let totalSteps = 0
  const useSteps = semantics.steps.length > 0 && semantics.steps.length === semantics.stepCount
  if (useSteps) {
    for (const step of steps) {
      const target = buckets.get(step.categoryId) ?? otherBucket
      target.tokens += step.tokens
      target.reasoningTokens += step.reasoningTokens
      target.steps++
      totalTokens += step.tokens
      totalSteps++
    }
  } else {
    for (const item of interactions) {
      const target = buckets.get(item.categoryId) ?? otherBucket
      target.tokens += item.tokens
      target.reasoningTokens += item.reasoningTokens
      target.steps += item.steps
      totalTokens += item.tokens
      totalSteps += item.steps
    }
  }

  const all = [...buckets.values()]
  if (otherBucket.steps > 0 || otherBucket.tokens > 0) all.push(otherBucket)
  const denom = totalTokens > 0 ? totalTokens : Math.max(1, totalSteps)
  const useTokens = totalTokens > 0
  for (const cat of all) {
    cat.share = totalSteps === 0 ? 0 : (useTokens ? cat.tokens : cat.steps) / denom
  }
  return { categories: all, interactions, steps }
}

export function projectAiSemantics(
  semantics: SemanticsAnalysis,
  ai: SemanticAiResponse,
  t: Translate,
): SemanticProjection {
  if (ai.status !== 'ok' || ai.categories.length === 0) return projectPresetSemantics(semantics, t)
  const catMap = new Map(ai.categories.map(cat => [cat.id, cat]))
  const fallback = ai.categories[0]
  const interMap = new Map(ai.interactions.map(item => [item.index, item]))
  const stepMap = new Map(ai.steps.map(item => [item.seq, item]))

  const interactions: SemanticDisplayInteraction[] = semantics.interactions.map((item) => {
    const tag = interMap.get(item.index)
    const cat = (tag === undefined ? undefined : catMap.get(tag.categoryId)) ?? fallback
    return {
      index: item.index,
      seq: item.seq,
      startSeq: item.startSeq,
      endSeq: item.endSeq,
      prompt: item.prompt,
      intent: cat.label,
      categoryId: cat.id,
      categoryLabel: cat.label,
      color: cat.color,
      tokens: item.tokens,
      reasoningTokens: item.reasoningTokens,
      steps: item.steps,
      errors: item.errors,
      share: item.share,
      ...(tag?.reason === undefined ? {} : { reason: tag.reason }),
    }
  })

  const steps: SemanticDisplayStep[] = semantics.steps.map((step) => {
    const tag = stepMap.get(step.seq)
    const interTag = interMap.get(step.interactionIndex)
    const cat = (tag === undefined ? undefined : catMap.get(tag.categoryId))
      ?? (interTag === undefined ? undefined : catMap.get(interTag.categoryId))
      ?? fallback
    return {
      seq: step.seq,
      ...(step.step === undefined ? {} : { step: step.step }),
      interactionIndex: step.interactionIndex,
      categoryId: cat.id,
      categoryLabel: cat.label,
      color: cat.color,
      tokens: step.tokens,
      reasoningTokens: step.reasoningTokens,
      errors: step.errors,
      tools: step.tools,
      ...(step.snippet === undefined ? {} : { snippet: step.snippet }),
      ...(step.errorSnippet === undefined ? {} : { errorSnippet: step.errorSnippet }),
      ...(tag?.reason === undefined ? {} : { reason: tag.reason }),
    }
  })

  return {
    categories: ai.categories.map(c => ({ ...c })),
    interactions,
    steps,
  }
}

export function severityOfKind(kind: string): FindingSeverity {
  if (kind === 'tool-error-loop' || kind === 'unrecovered-error' || kind === 'post-compaction-error' || kind === 'rework-loop') {
    return 'high'
  }
  if (kind === 'repetition' || kind === 'backtracking' || kind === 'plan-drift' || kind === 'unverified-changes' || kind === 'post-compaction-reread') {
    return 'rework'
  }
  return 'low'
}

function nearestStep(steps: readonly SemanticStep[], seq: number): SemanticStep | undefined {
  let best: SemanticStep | undefined
  for (const step of steps) {
    if (step.seq === seq) return step
    if (step.seq <= seq) best = step
    else break
  }
  return best
}

export function enrichLoopFindings(
  cot: CotAnalysis | undefined,
  taskFlow: TaskFlowAnalysis | undefined,
  semantics: SemanticsAnalysis | undefined,
): EnrichedFinding[] {
  const semSteps = semantics?.steps ?? []
  const cotSteps = new Map((cot?.steps ?? []).map(step => [step.seq, step]))
  const items: EnrichedFinding[] = []

  const pushCot = (finding: CotFinding, index: number): void => {
    const sem = nearestStep(semSteps, finding.seq)
    const cs = cotSteps.get(finding.seq)
    items.push({
      key: `cot/${finding.kind}/${finding.seq}/${index}`,
      source: 'cot',
      kind: finding.kind,
      severity: severityOfKind(finding.kind),
      seq: finding.seq,
      ...(finding.step === undefined ? {} : { step: finding.step }),
      ...(sem === undefined ? {} : { interactionIndex: sem.interactionIndex }),
      reasoningTokens: cs?.reasoningTokens ?? sem?.reasoningTokens,
      repeatRate: cs?.withinStepRepeatRate ?? cs?.adjacentStepRepeatRate ?? null,
      snippet: sem?.snippet,
      errorSnippet: sem?.errorSnippet,
      tools: sem?.tools ?? [],
    })
  }

  const pushTask = (finding: TaskFlowFinding, index: number): void => {
    const sem = nearestStep(semSteps, finding.seq)
    const detail = finding.kind === 'rework-loop'
      ? `×${finding.cycles}`
      : finding.kind === 'unverified-changes'
        ? `${finding.changes}`
        : undefined
    items.push({
      key: `task/${finding.kind}/${finding.seq}/${index}`,
      source: 'taskFlow',
      kind: finding.kind,
      severity: severityOfKind(finding.kind),
      seq: finding.seq,
      ...(sem === undefined ? {} : { interactionIndex: sem.interactionIndex }),
      reasoningTokens: sem?.reasoningTokens,
      snippet: sem?.snippet,
      errorSnippet: sem?.errorSnippet,
      tools: sem?.tools ?? [],
      ...(detail === undefined ? {} : { detail }),
    })
  }

  const cotFindings = cot?.findings ?? []
  for (let i = 0; i < cotFindings.length; i++) pushCot(cotFindings[i], i)
  const taskFindings = taskFlow?.findings ?? []
  for (let i = 0; i < taskFindings.length; i++) pushTask(taskFindings[i], i)

  const order: Record<FindingSeverity, number> = { high: 0, rework: 1, low: 2 }
  items.sort((a, b) => order[a.severity] - order[b.severity] || a.seq - b.seq)
  return items
}

export function groupFindings(items: readonly EnrichedFinding[]): FindingGroup[] {
  const map = new Map<string, FindingGroup>()
  for (const item of items) {
    const existing = map.get(item.kind)
    if (existing !== undefined) existing.items.push(item)
    else map.set(item.kind, { kind: item.kind, severity: item.severity, items: [item] })
  }
  return [...map.values()]
}

export function branchToneOf(branch: DelegationBranch): 'good' | 'warn' | 'bad' {
  if (branch.status === 'failed' || (branch.status === 'completed' && branch.outputTokens === 0)) return 'bad'
  if ((branch.repeatedExplorationRate ?? 0) >= 0.3 || (branch.briefToOutputRatio ?? 0) >= 20) return 'warn'
  return 'good'
}

export function branchWasteScore(branch: DelegationBranch): number {
  const failBoost = branch.status === 'failed' ? 2 : 0
  const repeat = (branch.repeatedExplorationRate ?? 0) * 1.5
  const lowOut = branch.status === 'completed' && branch.outputTokens === 0 ? 1.5 : 0
  const tokWeight = Math.min(1, (branch.childTokens ?? 0) / 200_000)
  return failBoost + repeat + lowOut + tokWeight
}

export function buildFleetGantt(delegation: DelegationAnalysis): {
  lanes: number
  bars: GanttBar[]
  gaps: GanttGap[]
  minTime: number
  maxTime: number
} {
  const timed = delegation.branches
    .map((branch, index) => {
      const start = branch.dispatchedAt
      const hasDuration = branch.finishedAt !== undefined || (branch.durationMs !== undefined && branch.durationMs > 0)
      const end = branch.finishedAt ?? (branch.durationMs !== undefined ? start + Math.max(1, branch.durationMs) : start + 1)
      return { branch, index, start, end: Math.max(start + 1, end), hasDuration }
    })
    .filter(item => Number.isFinite(item.start) && item.start > 0)
    .sort((a, b) => a.start - b.start || a.end - b.end)

  if (timed.length === 0) return { lanes: 0, bars: [], gaps: [], minTime: 0, maxTime: 0 }
  const minTime = timed[0].start
  const maxTime = timed.reduce((max, item) => Math.max(max, item.end), minTime + 1)
  const span = Math.max(1, maxTime - minTime)

  const laneEnds: number[] = []
  const bars: GanttBar[] = []
  for (const item of timed) {
    let lane = laneEnds.findIndex(end => end <= item.start)
    if (lane < 0) {
      if (laneEnds.length < 6) {
        lane = laneEnds.length
        laneEnds.push(item.end)
      } else {
        let best = 0
        for (let i = 1; i < laneEnds.length; i++) if (laneEnds[i] < laneEnds[best]) best = i
        lane = best
        laneEnds[best] = Math.max(laneEnds[best], item.end)
      }
    } else {
      laneEnds[lane] = item.end
    }
    const rawStart = ((item.start - minTime) / span) * 100
    const startPct = Math.min(98.8, Math.max(0, rawStart))
    const widthPct = Math.min(100 - startPct, Math.max(1.2, ((item.end - item.start) / span) * 100))
    bars.push({
      branch: item.branch,
      index: item.index,
      lane,
      startPct,
      widthPct,
      tone: branchToneOf(item.branch),
    })
  }

  const gaps: GanttGap[] = []
  const bounded = timed.filter(item => item.hasDuration)
  if (bounded.length > 1) {
    let busyEnd = bounded[0].end
    for (let i = 1; i < bounded.length; i++) {
      const next = bounded[i]
      if (next.start > busyEnd) {
        const durationMs = next.start - busyEnd
        if (durationMs / span >= 0.025) {
          gaps.push({
            startPct: ((busyEnd - minTime) / span) * 100,
            widthPct: (durationMs / span) * 100,
            durationMs,
          })
        }
      }
      if (next.end > busyEnd) busyEnd = next.end
    }
  }

  return { lanes: laneEnds.length, bars, gaps, minTime, maxTime }
}

export function filterFleetBranches(
  branches: readonly DelegationBranch[],
  filter: FleetFilter,
  query: string,
  sort: FleetSort,
): DelegationBranch[] {
  const q = query.trim().toLowerCase()
  const filtered = branches.filter((branch) => {
    if (filter === 'repeat' && (branch.repeatedExplorationRate ?? 0) < 0.25) return false
    if (filter === 'waste' && branchToneOf(branch) !== 'warn' && branchToneOf(branch) !== 'bad') return false
    if (filter === 'failed' && branch.status !== 'failed') return false
    if (q !== '') {
      const hay = `${branch.label ?? ''} ${branch.childId ?? ''} ${branch.harness ?? branch.source}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
  return filtered.sort((a, b) => {
    if (sort === 'tokens') return (b.childTokens ?? 0) - (a.childTokens ?? 0)
    if (sort === 'duration') return (b.durationMs ?? 0) - (a.durationMs ?? 0)
    if (sort === 'repeat') return (b.repeatedExplorationRate ?? 0) - (a.repeatedExplorationRate ?? 0)
    return branchWasteScore(b) - branchWasteScore(a)
  })
}

export function stageDistributionOf(taskFlow: TaskFlowAnalysis, mode: 'time' | 'tokens'): StageShare[] {
  const totals = new Map<StageShare['phase'], number>()
  const order: StageShare['phase'][] = ['explore', 'plan', 'implement', 'verify', 'fix', 'deliver']
  let sum = 0
  for (const seg of taskFlow.phases) {
    const val = mode === 'time' ? Math.max(0, seg.elapsedMs) : Math.max(0, seg.tokens)
    totals.set(seg.phase, (totals.get(seg.phase) ?? 0) + val)
    sum += val
  }
  if (sum === 0) {
    for (const seg of taskFlow.phases) {
      const val = Math.max(1, seg.steps)
      totals.set(seg.phase, (totals.get(seg.phase) as number) + val)
      sum += val
    }
  }
  return order
    .map((phase) => {
      const value = totals.get(phase) ?? 0
      return { phase, value, share: sum === 0 ? 0 : value / sum, color: STAGE_COLORS[phase] }
    })
    .filter(item => item.value > 0)
}

export function averageRepeatExploration(branches: readonly DelegationBranch[]): number | null {
  let sum = 0
  let count = 0
  for (const branch of branches) {
    if (typeof branch.repeatedExplorationRate === 'number' && Number.isFinite(branch.repeatedExplorationRate)) {
      sum += branch.repeatedExplorationRate
      count++
    }
  }
  return count === 0 ? null : sum / count
}

export function healthSummaryOf(
  semantics: SemanticsAnalysis | undefined,
  cot: CotAnalysis | undefined,
  delegation: DelegationAnalysis | undefined,
  taskFlow: TaskFlowAnalysis | undefined,
): {
  effectiveShare: number | null
  effectiveTone: HealthTone
  loopCount: number
  highLoopCount: number
  loopTone: HealthTone
  peakConcurrency: number
  avgRepeat: number | null
  fleetTone: HealthTone
  planAlignment: number | null
  driftTone: HealthTone
} {
  const effectiveShare = semantics !== undefined && semantics.stepCount > 0 ? semantics.effectiveShare : null
  const effectiveTone: HealthTone = effectiveShare === null ? 'ok'
    : effectiveShare >= 0.65 ? 'ok' : effectiveShare >= 0.45 ? 'warn' : 'bad'

  const findings = enrichLoopFindings(cot, taskFlow, semantics)
  const highLoopCount = findings.filter(f => f.severity === 'high').length
  const loopTone: HealthTone = highLoopCount > 0 ? 'bad' : findings.length > 0 ? 'warn' : 'ok'

  const peakConcurrency = delegation?.peakConcurrency ?? 0
  const avgRepeat = delegation === undefined ? null : averageRepeatExploration(delegation.branches)
  const fleetTone: HealthTone = (delegation?.findings.some(f => f.kind === 'failed') ?? false)
    ? 'bad'
    : (avgRepeat !== null && avgRepeat >= 0.25) || (delegation?.findingCount ?? 0) > 0 ? 'warn' : 'ok'

  const planAlignment = cot?.planAlignmentRate ?? null
  const driftIssues = (taskFlow?.reworkCycles ?? 0) + (taskFlow?.unverifiedChanges ?? 0)
  const driftTone: HealthTone = (planAlignment !== null && planAlignment < 0.6) || driftIssues >= 4
    ? 'bad'
    : (planAlignment !== null && planAlignment < 0.85) || driftIssues > 0 ? 'warn' : 'ok'

  return {
    effectiveShare,
    effectiveTone,
    loopCount: findings.length,
    highLoopCount,
    loopTone,
    peakConcurrency,
    avgRepeat,
    fleetTone,
    planAlignment,
    driftTone,
  }
}
