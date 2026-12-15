import { ANALYSIS_PARTS } from '../../shared/analysis'
import { asPlainObject } from '../../shared/decode'
import { parseExternalSessionId } from '../../shared/external'
import { analyzeCot, type CotFinding } from '../analysis/cot'
import { analyzeDelegation, type DelegationFinding } from '../analysis/delegation'
import { analyzeSemantics } from '../analysis/semantics'
import { analyzeSkills, type SkillFinding } from '../analysis/skills'
import { analyzeTaskFlow, type TaskFlowFinding } from '../analysis/taskFlow'
import type { ColdReadGate } from '../coldRead'
import { isRequestSessionId } from '../postRoute'

export const DIAGNOSE_SESSION_TOOL_NAME = 'context_diagnose_session'
export const DIAGNOSE_PARTS = ['summary', ...ANALYSIS_PARTS] as const

export interface DiagnoseSessionFacts {
  title?: string
  cwd?: string
  model?: string
  provider?: string
  steps: number
  turns: number
  totalTokens: number
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  costUsd?: number
  peakOccupancy?: number
  compactions: number
  prunes: number
  injects: number
  modelSwitches: number
  activeMs?: number
  toolBusyMs?: number
  waitMs?: number
  decodeMs?: number
  topTools?: readonly { name: string; calls: number; tokens?: number; ms?: number }[]
  topSpikes?: readonly { step: number; seq: number; deltaTokens: number; totalTokens: number }[]
}

interface Observation {
  events: readonly unknown[]
  inheritedEventCount?: number
  revision?: string
  isLive?: boolean
  header?: Record<string, unknown>
  release: () => void
}

export interface DiagnoseSessionDeps {
  coldReads: ColdReadGate
  observe: (sessionId: string, signal?: AbortSignal) => Promise<Observation | null>
  factsOf?: (sessionId: string, signal?: AbortSignal) => Promise<DiagnoseSessionFacts | null>
}

type Part = (typeof DIAGNOSE_PARTS)[number]
type Context = { agent?: { id?: string }; signal?: AbortSignal }
type FindingKind = CotFinding['kind'] | SkillFinding['kind'] | TaskFlowFinding['kind'] | DelegationFinding['kind']
type Finding = {
  source: Exclude<Part, 'summary' | 'semantics'>
  kind: FindingKind
  seq: number
  detail?: string
  step?: number
  childId?: string
}

const MAX_BYTES = 12_288
const MAX_SESSION_ID = 512
const MAX_CHILDREN = 16
const MAX_FINDINGS = 64
const MAX_TOKEN_DRIVERS = 8
const TEXT_CHARS = 256

const SEVERITY = {
  'tool-error-loop': 'high',
  'unrecovered-error': 'high',
  'post-compaction-error': 'high',
  'rework-loop': 'high',
  failed: 'high',
  repetition: 'rework',
  backtracking: 'rework',
  'plan-drift': 'rework',
  'unverified-changes': 'rework',
  'post-compaction-reread': 'rework',
  'high-cost-low-output': 'medium',
  'empty-output': 'medium',
  unused: 'medium',
  'context-growth': 'low',
  'reload-after-compaction': 'low',
  overthinking: 'low',
  underthinking: 'low',
} as const satisfies Record<FindingKind, 'high' | 'medium' | 'rework' | 'low'>
const PRIORITY = { high: 0, medium: 1, rework: 1, low: 2 }

function checkAbort(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new Error('Session diagnosis aborted')
}

function validId(value: unknown): value is string {
  return isRequestSessionId(value) && value.length <= MAX_SESSION_ID && value.trim() !== ''
}

const ALLOWED_ARGS = new Set(['sessionId', 'parts', 'maxFindings'])
const CHILD_CONCURRENCY = 8

function requestOf(args: unknown, exec: Context) {
  const input = args === undefined ? {} : asPlainObject(args)
  if (input === null) throw new Error('Diagnosis arguments must be an object')
  for (const key of Object.keys(input)) {
    if (!ALLOWED_ARGS.has(key)) throw new Error(`Unknown diagnosis argument "${key}"`)
  }
  const sessionId = input.sessionId === undefined ? exec.agent?.id : input.sessionId
  if (!validId(sessionId)) throw new Error('Provide a valid sessionId when no calling session is available')
  const parts = input.parts === undefined ? DIAGNOSE_PARTS : input.parts
  if (!Array.isArray(parts) || parts.length === 0 || !Array.from(parts as Part[]).every(part => DIAGNOSE_PARTS.includes(part))) {
    throw new Error('parts must be a non-empty array of diagnosis parts')
  }
  const maxFindings = input.maxFindings === undefined ? 25 : input.maxFindings
  if (typeof maxFindings !== 'number' || !Number.isInteger(maxFindings) || maxFindings < 1 || maxFindings > MAX_FINDINGS) {
    throw new Error('maxFindings must be an integer from 1 to 64')
  }
  return { sessionId, parts: new Set<Part>(parts as Part[]), maxFindings }
}

async function observeOf(deps: DiagnoseSessionDeps, sessionId: string, signal: AbortSignal | undefined): Promise<Observation | null> {
  try {
    return await deps.observe(sessionId, signal)
  } catch {
    return null
  }
}

function releaseOf(observation: Observation | null): void {
  try {
    observation?.release()
  } catch {
    return
  }
}

async function analyzeFleet(
  deps: DiagnoseSessionDeps, sessionId: string, { events, inheritedEventCount }: Observation,
  hostId: string | undefined, signal: AbortSignal | undefined,
) {
  const ids = new Set<string>()
  const inherited = Math.max(0, inheritedEventCount ?? 0)
  for (let index = inherited; index < events.length; index++) {
    const row = asPlainObject(events[index])
    if (row?.type !== 'subagent/catalog') continue
    const id = asPlainObject(row.data)?.childId
    if (validId(id) && id !== sessionId) ids.add(id)
  }
  const children = new Map<string, Observation>()
  const leases: (Observation | null)[] = []
  const ordered = [...ids].slice(0, MAX_CHILDREN)
  try {
    for (let offset = 0; offset < ordered.length; offset += CHILD_CONCURRENCY) {
      const batch = ordered.slice(offset, offset + CHILD_CONCURRENCY)
      const results = await Promise.all(batch.map(async id => ({ id, child: await observeOf(deps, id, signal) })))
      for (const { child } of results) leases.push(child)
      checkAbort(signal)
      for (const { id, child } of results) {
        if (child !== null && Array.isArray(child.events)) children.set(id, child)
      }
    }
    const data = analyzeDelegation(events, { children, inheritedEventCount: inherited, ...(hostId === undefined ? {} : { hostId }) })
    return { data, analyzedChildCount: children.size, totalChildCount: ids.size }
  } finally {
    for (const child of leases) releaseOf(child)
  }
}

async function analyze(deps: DiagnoseSessionDeps, request: ReturnType<typeof requestOf>, signal: AbortSignal | undefined) {
  checkAbort(signal)
  const { sessionId, parts } = request
  const observation = await observeOf(deps, sessionId, signal)
  try {
    checkAbort(signal)
    if (observation === null || !Array.isArray(observation.events)) return null
    const { events, header, revision, isLive } = observation
    const id = parseExternalSessionId(sessionId)
    const hostId = id?.hostId
    const resolved = id?.source === 'paseo' && hostId !== undefined ? parseExternalSessionId(header?.id) : null
    const source = resolved !== null && resolved.hostId === hostId ? resolved.source : id?.source ?? 'dsh'
    const cotFidelity = source === 'codex' ? 'summary' : source === 'paseo' ? 'none' : 'plaintext'
    const cot = parts.has('cot') ? analyzeCot(events, { cotFidelity }) : undefined
    const semantics = parts.has('semantics') ? analyzeSemantics(events) : undefined
    const skills = parts.has('skills') ? analyzeSkills(events as Parameters<typeof analyzeSkills>[0]) : undefined
    const taskFlow = parts.has('taskFlow') ? analyzeTaskFlow(events, { maxTasks: 0, maxPhases: 0 }) : undefined
    const fleet = parts.has('delegation') ? await analyzeFleet(deps, sessionId, observation, hostId, signal) : undefined
    checkAbort(signal)
    return {
      header: header ?? null,
      revision: revision ?? null,
      isLive: isLive === true,
      source,
      ...(cot === undefined ? {} : { cot }),
      ...(semantics === undefined ? {} : { semantics }),
      ...(skills === undefined ? {} : { skills }),
      ...(taskFlow === undefined ? {} : { taskFlow }),
      ...(fleet === undefined ? {} : { fleet }),
    }
  } finally {
    releaseOf(observation)
  }
}

function taskDetail(finding: TaskFlowFinding): string {
  switch (finding.kind) {
    case 'rework-loop': return `${finding.cycles} rework cycles`
    case 'unverified-changes': return `${finding.changes} changes without verification`
    case 'context-growth': return `${finding.tokens} tokens added during ${finding.phase}, starting at seq ${finding.startSeq}`
  }
}

const METRICS = [
  'steps', 'turns', 'totalTokens', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'costUsd', 'peakOccupancy',
  'compactions', 'prunes', 'injects', 'modelSwitches', 'activeMs', 'toolBusyMs', 'waitMs', 'decodeMs',
] as const

function pickNumbers<K extends string>(keys: readonly K[], input: Partial<Record<NoInfer<K>, number>>): Partial<Record<K, number>> {
  const picked: Partial<Record<K, number>> = {}
  for (const key of keys) {
    const value = input[key]
    if (typeof value === 'number' && Number.isFinite(value)) picked[key] = value + 0
  }
  return picked
}

function reportOf(
  request: ReturnType<typeof requestOf>, analysis: NonNullable<Awaited<ReturnType<typeof analyze>>>, facts: DiagnoseSessionFacts | null,
) {
  const { header, revision, isLive, source, cot, semantics, skills, taskFlow, fleet } = analysis
  const delegation = fleet?.data
  const findings: Finding[] = []
  if (cot !== undefined) {
    for (const { kind, seq, step } of cot.findings) {
      findings.push({ source: 'cot', kind, seq, ...(step === undefined ? {} : { step }) })
    }
  }
  if (taskFlow !== undefined) {
    for (const finding of taskFlow.findings) findings.push({ source: 'taskFlow', kind: finding.kind, seq: finding.seq, detail: taskDetail(finding) })
  }
  if (skills !== undefined) {
    for (const { kind, loadedSeq, name } of skills.findings) findings.push({ source: 'skills', kind, seq: loadedSeq, detail: name })
  }
  if (delegation !== undefined) {
    for (const { kind, dispatchSeq, childId } of delegation.findings) {
      findings.push({ source: 'delegation', kind, seq: dispatchSeq, ...(childId === undefined ? {} : { childId }) })
    }
  }
  const ranked = findings.map(finding => ({ ...finding, severity: SEVERITY[finding.kind] }))
    .sort((a, b) => PRIORITY[a.severity] - PRIORITY[b.severity] || a.seq - b.seq)
  const semanticSteps = new Map(semantics?.steps.map(step => [step.seq, step]))

  const failed = delegation?.branches.filter(branch => branch.status === 'failed') ?? []
  const failedBranches = delegation === undefined ? null
    : delegation.branches.length === delegation.branchCount ? failed.length
      : delegation.findings.length === delegation.findingCount ? delegation.findings.filter(finding => finding.kind === 'failed').length : null
  const metrics = facts === null ? undefined : pickNumbers(METRICS, facts)
  const promptTokens = (metrics?.totalTokens ?? 0) - (metrics?.outputTokens ?? 0)
  const cacheRead = metrics?.cacheReadTokens
  if (metrics?.outputTokens !== undefined && cacheRead !== undefined && cacheRead >= 0 && promptTokens > 0 && cacheRead <= promptTokens) {
    Object.assign(metrics, { cacheReadRatio: cacheRead / promptTokens })
  }

  const session: Record<string, string | boolean> = { sessionId: request.sessionId, source, isLive }
  const cotCapped = cot?.findings.length === MAX_FINDINGS
  const skillRowsCapped = skills !== undefined && skills.distinctSkills > skills.rows.length
  const report = {
    ok: true,
    session,
    truncated: false,
    ...(metrics === undefined ? {} : { metrics, topTokenDrivers: { tools: [] as unknown[], spikes: [] as unknown[] } }),
    health: {
      ...(semantics === undefined ? {} : { wasteShare: semantics.categories.waste.share, reworkShare: semantics.categories.rework.share }),
      ...(cot === undefined ? {} : {
        cotFidelity: cot.cotFidelity,
        driftCount: cotCapped ? null : cot.findings.filter(finding => finding.kind === 'plan-drift').length,
      }),
      ...(cot === undefined && taskFlow === undefined ? {} : { loopCount: (cot?.toolErrorLoops ?? 0) + (taskFlow?.reworkCycles ?? 0) }),
      ...(skills === undefined ? {} : {
        unusedSkillCount: skillRowsCapped ? null : skills.rows.filter(row => row.utilization === 'unused').length,
      }),
      ...(delegation === undefined ? {} : {
        delegationBranches: delegation.branchCount,
        failedBranches,
        reviewLoops: delegation.reviewLoopCount,
      }),
    },
    findings: [] as unknown[],
    ...(skills === undefined ? {} : { skillsSummary: {
      distinctSkills: skills.distinctSkills, loads: skills.loads, residencyTokens: skills.residencyTokens, rows: [] as unknown[],
    } }),
    ...(fleet === undefined ? {} : { delegationSummary: {
      branchCount: fleet.data.branchCount,
      peakConcurrency: fleet.data.peakConcurrency,
      overlapRate: fleet.data.overlapRate,
      serialWaitMs: fleet.data.serialWaitMs,
      reviewLoopCount: fleet.data.reviewLoopCount,
      completedReviewLoopCount: fleet.data.completedReviewLoopCount,
      analyzedChildCount: fleet.analyzedChildCount,
      totalChildCount: fleet.totalChildCount,
      failedBranches: [] as unknown[],
      reviewLoops: [] as unknown[],
    } }),
  }
  const clip = (value: string): string => {
    if (value.length <= TEXT_CHARS) return value
    report.truncated = true
    return value.slice(0, TEXT_CHARS - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…'
  }
  for (const key of ['title', 'cwd', 'model', 'provider', 'revision'] as const) {
    const value = key === 'revision' ? revision : facts?.[key] ?? header?.[key]
    if (typeof value === 'string' && value !== '') session[key] = clip(value)
  }

  let remaining = MAX_BYTES - Buffer.byteLength(JSON.stringify(report))
  function append<T>(target: unknown[], items: readonly T[], project: (item: T) => object): void {
    for (const item of items) {
      const value = project(item)
      const bytes = Buffer.byteLength(JSON.stringify(value)) + Number(target.length > 0)
      if (bytes > remaining) {
        report.truncated = true
        break
      }
      target.push(value)
      remaining -= bytes
    }
  }

  report.truncated ||= ranked.length > request.maxFindings || cotCapped || skillRowsCapped || skills?.findings.length === MAX_FINDINGS
    || (fleet !== undefined && (fleet.analyzedChildCount < fleet.totalChildCount || fleet.data.findingCount > fleet.data.findings.length
      || fleet.data.reviewLoopCount > fleet.data.reviewLoops.length))
  if (report.topTokenDrivers !== undefined) {
    const spikes = facts?.topSpikes ?? []
    const tools = facts?.topTools ?? []
    report.truncated ||= spikes.length > MAX_TOKEN_DRIVERS || tools.length > MAX_TOKEN_DRIVERS
    append(report.topTokenDrivers.spikes, spikes.slice(0, MAX_TOKEN_DRIVERS), spike =>
      pickNumbers(['step', 'seq', 'deltaTokens', 'totalTokens'] as const, spike))
    append(report.topTokenDrivers.tools, tools.slice(0, MAX_TOKEN_DRIVERS), tool => ({
      name: clip(tool.name), ...pickNumbers(['calls', 'tokens', 'ms'] as const, tool),
    }))
  }
  append(report.findings, ranked.slice(0, request.maxFindings), ({ detail, seq, step, ...finding }) => {
    const match = semanticSteps.get(seq)
    const actualStep = step ?? match?.step
    return {
      ...finding,
      seq,
      detail: detail === undefined ? finding.kind.replaceAll('-', ' ') : clip(detail),
      ...(actualStep === undefined ? {} : { step: actualStep }),
      ...(match === undefined ? {} : { interactionIndex: match.interactionIndex }),
    }
  })
  if (report.delegationSummary !== undefined && delegation !== undefined) {
    append(report.delegationSummary.failedBranches, failed, ({ dispatchSeq, childId, returnSeq }) => ({
      dispatchSeq, ...(childId === undefined ? {} : { childId }), ...(returnSeq === undefined ? {} : { returnSeq }),
    }))
    append(report.delegationSummary.reviewLoops, delegation.reviewLoops, loop => loop)
  }
  if (report.skillsSummary !== undefined && skills !== undefined) {
    append(report.skillsSummary.rows, skills.rows, ({ name, loadedSeq, residencyTokens, utilization }) => ({
      name: clip(name), loadedSeq, residencyTokens, utilization,
    }))
  }
  return report
}

export function createDiagnoseSessionTool(deps: DiagnoseSessionDeps) {
  return {
    name: DIAGNOSE_SESSION_TOOL_NAME,
    description: 'Diagnose session health, token drivers, rework, skill usage and delegation with evidence sequence numbers.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Native or external session ID. Defaults to the calling session.' },
        parts: {
          type: 'array',
          items: { type: 'string', enum: [...DIAGNOSE_PARTS] },
          description: 'One or more diagnosis sections. Defaults to all sections.',
        },
        maxFindings: { type: 'integer', description: 'Maximum number of findings from 1 to 64. Defaults to 25.', default: 25 },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
    },
    isConcurrencySafe: () => true,
    timeoutMs: 30_000,
    async execute(args: unknown, exec: Context): Promise<Record<string, unknown>> {
      const { signal } = exec
      checkAbort(signal)
      const request = requestOf(args, exec)
      const analysis = await deps.coldReads.admit(() => analyze(deps, request, signal))
      checkAbort(signal)
      if (analysis === undefined) return { ok: false, error: 'cold_read_skipped', sessionId: request.sessionId }
      if (analysis === null) return { ok: false, error: 'session_not_found', sessionId: request.sessionId }
      const facts = request.parts.has('summary') ? (await deps.factsOf?.(request.sessionId, signal)) ?? null : null
      checkAbort(signal)
      return reportOf(request, analysis, facts)
    },
  }
}
