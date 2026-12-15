import { Buffer } from 'node:buffer'
import type { OverviewCoverage, OverviewSourceFilter } from '../../shared/types'
import { optionalNumOf } from '../overviewDecode'
import { asRecord } from '../record'

export const LIST_SESSIONS_TOOL_NAME = 'context_list_sessions'

const RANGES = ['today', '7d', '30d', 'all'] as const
const SESSION_SOURCES = ['dsh', 'claude', 'codex', 'antigravity', 'paseo'] as const satisfies readonly SessionListCandidate['source'][]
const SOURCES = ['all', 'native', ...SESSION_SOURCES] as const
const COVERAGES = ['all', 'active', 'archived'] as const satisfies readonly OverviewCoverage[]
const SORTS = ['updated', 'tokens', 'cost', 'steps', 'duration'] as const
const MAX_OUTPUT_BYTES = 12_288
const MAX_LIMIT = 50

export interface SessionListCandidate {
  sessionId: string
  title?: string
  source: Exclude<OverviewSourceFilter, 'all'>
  hostId?: string
  hostLabel?: string
  cwd?: string
  updatedAt: number
  steps: number
  turns: number
  totalTokens: number
  currentTokens?: number
  contextWindow?: number
  costUsd?: number
  activeMs?: number
  hasFleet?: boolean
  archived?: boolean
}

export interface ListSessionsDeps {
  queryRows: (params: {
    range: typeof RANGES[number]
    source: OverviewSourceFilter
    coverage: OverviewCoverage
    signal?: AbortSignal
  }) => Promise<readonly SessionListCandidate[] | null>
}

interface ToolRunContextLike {
  agent?: { readonly id: string }
  signal?: AbortSignal
}

type ListedSession = SessionListCandidate & { peakOccupancy?: number }

interface ListResult {
  totalMatched: number
  returned: number
  truncated: boolean
  sessions: ListedSession[]
}

type ListSessionsResult = ListResult & ({ ok: true } | { ok: false; error: 'overview_unavailable' })

const stringSchema = { type: 'string' as const }
const numberSchema = { type: 'number' as const }
const integerSchema = { type: 'integer' as const }
const booleanSchema = { type: 'boolean' as const }

const parameters = {
  range: { ...stringSchema, enum: [...RANGES], default: '30d' as const, description: 'Session activity range.' },
  source: { ...stringSchema, enum: [...SOURCES], default: 'all' as const, description: 'Harness source. Native is an alias for dsh.' },
  coverage: { ...stringSchema, enum: [...COVERAGES], default: 'all' as const, description: 'Include all, active, or archived sessions.' },
  cwd: { ...stringSchema, description: 'Case-insensitive substring of the working directory.' },
  query: { ...stringSchema, description: 'Case-insensitive substring of the session ID, title, working directory, or host label.' },
  sort: { ...stringSchema, enum: [...SORTS], default: 'updated' as const, description: 'Metric to rank in descending order.' },
  limit: { ...integerSchema, default: 15, description: `Maximum number of sessions to return, from 1 to ${MAX_LIMIT}.` },
  excludeSelf: { ...booleanSchema, default: true, description: 'Exclude the calling session.' },
}

const sessionSchema = {
  type: 'object' as const,
  additionalProperties: false,
  required: ['sessionId', 'source', 'updatedAt', 'steps', 'turns', 'totalTokens'],
  properties: {
    sessionId: stringSchema,
    title: stringSchema,
    source: { ...stringSchema, enum: [...SESSION_SOURCES] },
    hostId: stringSchema,
    hostLabel: stringSchema,
    cwd: stringSchema,
    updatedAt: numberSchema,
    steps: numberSchema,
    turns: numberSchema,
    totalTokens: numberSchema,
    currentTokens: numberSchema,
    contextWindow: numberSchema,
    costUsd: numberSchema,
    activeMs: numberSchema,
    hasFleet: booleanSchema,
    archived: booleanSchema,
    peakOccupancy: { ...numberSchema, description: 'Current tokens as a percentage of the context window, from 0 to 100.' },
  },
}

function readArguments(raw: unknown): Record<string, unknown> {
  if (raw === undefined) return {}
  let args: Record<string, unknown> | null = null
  try {
    const record = asRecord(raw)
    if (record !== null) {
      const prototype: unknown = Object.getPrototypeOf(record)
      if (prototype === Object.prototype || prototype === null) args = { ...record }
    }
  } catch {
    throw new Error('Could not read list sessions arguments.')
  }
  if (args === null) throw new Error('List sessions arguments must be an object.')
  for (const key of Reflect.ownKeys(args)) {
    if (typeof key !== 'string') throw new Error('List sessions arguments must use string keys.')
    if (!Object.hasOwn(parameters, key)) throw new Error(`Unknown list sessions argument "${key}".`)
  }
  return args
}

function enumArgument<T extends string>(value: unknown, key: string, choices: readonly T[], fallback: NoInfer<T>): T {
  if (value === undefined) return fallback
  const choice = choices.find(option => option === value)
  if (choice === undefined) throw new Error(`"${key}" must be one of ${choices.join(', ')}.`)
  return choice
}

function textArgument(value: unknown, key: string): string {
  if (value === undefined) return ''
  if (typeof value !== 'string') throw new Error(`"${key}" must be a string.`)
  return value.trim().toLowerCase()
}

function checkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new Error('Session listing was aborted.')
}

const ranks = {
  updated: (row: SessionListCandidate) => row.updatedAt,
  tokens: (row: SessionListCandidate) => row.totalTokens,
  cost: (row: SessionListCandidate) => optionalNumOf(row.costUsd) ?? -Infinity,
  steps: (row: SessionListCandidate) => row.steps,
  duration: (row: SessionListCandidate) => optionalNumOf(row.activeMs) ?? -Infinity,
} satisfies Record<typeof SORTS[number], (row: SessionListCandidate) => number>

function contains(value: string | undefined, query: string): boolean {
  return value?.toLowerCase().includes(query) === true
}

function topSessions(
  rows: readonly SessionListCandidate[],
  sort: typeof SORTS[number],
  limit: number,
  cwd: string,
  query: string,
  selfId: string | undefined,
) {
  const rank = ranks[sort]
  const compare = (left: SessionListCandidate, right: SessionListCandidate) => rank(right) - rank(left)
    || right.updatedAt - left.updatedAt
    || (left.sessionId < right.sessionId ? -1 : Number(left.sessionId > right.sessionId))
  const best: SessionListCandidate[] = []
  let totalMatched = 0
  for (const row of rows) {
    if (row.sessionId === selfId || (cwd !== '' && !contains(row.cwd, cwd))) continue
    if (query !== '' && !contains(row.sessionId, query) && !contains(row.title, query)
      && !contains(row.cwd, query) && !contains(row.hostLabel, query)) continue
    totalMatched++
    let low = 0
    let high = best.length
    while (low < high) {
      const middle = Math.floor((low + high) / 2)
      if (compare(row, best[middle]) < 0) high = middle
      else low = middle + 1
    }
    if (low === limit) continue
    best.splice(low, 0, row)
    if (best.length > limit) best.pop()
  }
  return { best, totalMatched }
}

function requiredMetric(value: number, key: string): number {
  if (!Number.isFinite(value)) throw new Error(`Session metric "${key}" must be finite.`)
  return value + 0
}

function sessionOf(row: SessionListCandidate): ListedSession | null {
  if (row.sessionId.length > MAX_OUTPUT_BYTES) return null
  const session: ListedSession = {
    sessionId: row.sessionId,
    source: row.source,
    updatedAt: requiredMetric(row.updatedAt, 'updatedAt'),
    steps: requiredMetric(row.steps, 'steps'),
    turns: requiredMetric(row.turns, 'turns'),
    totalTokens: requiredMetric(row.totalTokens, 'totalTokens'),
  }
  for (const key of ['title', 'hostId', 'hostLabel', 'cwd'] as const) {
    const value = row[key]
    if (value === undefined) continue
    if (value.length > MAX_OUTPUT_BYTES) return null
    session[key] = value
  }
  for (const key of ['currentTokens', 'contextWindow', 'costUsd', 'activeMs'] as const) {
    const value = optionalNumOf(row[key])
    if (value !== undefined) session[key] = value + 0
  }
  for (const key of ['hasFleet', 'archived'] as const) {
    const value = row[key]
    if (value !== undefined) session[key] = value
  }
  const { currentTokens, contextWindow } = session
  if (currentTokens !== undefined && contextWindow !== undefined && contextWindow > 0) {
    session.peakOccupancy = Math.max(0, Math.min(100, Math.round(currentTokens / contextWindow * 1000) / 10))
  }
  return session
}

function boundedResult(best: readonly SessionListCandidate[], totalMatched: number): ListResult & { ok: true } {
  const result: ListResult & { ok: true } = { ok: true, totalMatched, returned: 0, truncated: totalMatched > 0, sessions: [] }
  let sessionsBytes = 0
  for (const row of best) {
    const session = sessionOf(row)
    if (session === null) break
    const returned = result.returned + 1
    const truncated = returned < totalMatched
    const envelopeBytes = Buffer.byteLength(JSON.stringify({ ...result, returned, truncated, sessions: [] }))
    const separatorBytes = returned === 1 ? 0 : 1
    sessionsBytes += separatorBytes + Buffer.byteLength(JSON.stringify(session))
    if (envelopeBytes + sessionsBytes > MAX_OUTPUT_BYTES) break
    result.sessions.push(session)
    result.returned = returned
    result.truncated = truncated
  }
  return result
}

export function createListSessionsTool(deps: ListSessionsDeps) {
  return {
    name: LIST_SESSIONS_TOOL_NAME,
    description: 'Find and rank sessions across harnesses by recency, token use, cost, steps, or active duration.',
    parameters: { type: 'object', additionalProperties: false, properties: parameters },
    output: {
      schema: {
        type: 'object' as const,
        additionalProperties: false,
        required: ['ok', 'totalMatched', 'returned', 'truncated', 'sessions'],
        properties: {
          ok: booleanSchema,
          error: { ...stringSchema, const: 'overview_unavailable' },
          totalMatched: integerSchema,
          returned: integerSchema,
          truncated: booleanSchema,
          sessions: { type: 'array' as const, items: sessionSchema },
        },
      },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
    },
    isConcurrencySafe: () => true,
    timeoutMs: 15_000,
    async execute(raw: unknown, exec: ToolRunContextLike): Promise<ListSessionsResult> {
      const { signal } = exec
      checkAborted(signal)
      const args = readArguments(raw)
      const range = enumArgument(args.range, 'range', RANGES, parameters.range.default)
      const source = enumArgument(args.source, 'source', SOURCES, parameters.source.default)
      const coverage = enumArgument(args.coverage, 'coverage', COVERAGES, parameters.coverage.default)
      const sort = enumArgument(args.sort, 'sort', SORTS, parameters.sort.default)
      const cwd = textArgument(args.cwd, 'cwd')
      const query = textArgument(args.query, 'query')
      const limit = args.limit === undefined ? parameters.limit.default : args.limit
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
        throw new Error(`"limit" must be an integer from 1 to ${MAX_LIMIT}.`)
      }
      const excludeSelf = args.excludeSelf === undefined ? parameters.excludeSelf.default : args.excludeSelf
      if (typeof excludeSelf !== 'boolean') throw new Error('"excludeSelf" must be a boolean.')
      let rows: readonly SessionListCandidate[] | null
      try {
        rows = await deps.queryRows({
          range,
          source: source === 'native' ? 'dsh' : source,
          coverage,
          ...(signal === undefined ? {} : { signal }),
        })
      } finally {
        checkAborted(signal)
      }
      if (rows === null) return { ok: false, error: 'overview_unavailable', totalMatched: 0, returned: 0, truncated: false, sessions: [] }
      const { best, totalMatched } = topSessions(rows, sort, limit, cwd, query, excludeSelf ? exec.agent?.id : undefined)
      return boundedResult(best, totalMatched)
    },
  }
}
