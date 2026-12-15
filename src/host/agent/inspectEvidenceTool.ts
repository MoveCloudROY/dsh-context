import { Buffer } from 'node:buffer'
import { isRequestSessionId } from '../postRoute'
import { asRecord } from '../record'

export const INSPECT_EVIDENCE_TOOL_NAME = 'context_inspect_evidence'
export const EVIDENCE_VIEWS = ['delta', 'step', 'events', 'commands', 'fleet-branch'] as const

type EvidenceView = typeof EVIDENCE_VIEWS[number]

interface EvidencePage {
  items: readonly Record<string, unknown>[]
  total?: number
  nextCursor?: number
}

interface EvidenceEventOptions {
  fromSeq?: number
  toSeq?: number
  cursor?: number
  limit: number
}

export interface InspectEvidenceDeps {
  deltaOf: (sessionId: string, seq: number, baseSeq: number | null, signal?: AbortSignal) => Promise<Record<string, unknown> | null>
  stepOf: (sessionId: string, seq: number, signal?: AbortSignal) => Promise<Record<string, unknown> | null>
  eventsOf: (sessionId: string, options: EvidenceEventOptions, signal?: AbortSignal) => Promise<EvidencePage | null>
  commandsOf: (sessionId: string, options: { beforeSeq?: number; limit: number }, signal?: AbortSignal) => Promise<EvidencePage | null>
  fleetBranchOf: (sessionId: string, childSessionId: string, signal?: AbortSignal) => Promise<Record<string, unknown> | null>
}

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 100
const DEFAULT_MAX_CHARS = 10_000
const MIN_MAX_CHARS = 1_000
const MAX_MAX_CHARS = 20_000
const MAX_JSON_DEPTH = 32

const parameters = {
  type: 'object',
  required: ['sessionId', 'view'],
  additionalProperties: false,
  properties: {
    sessionId: { type: 'string', description: 'Non-empty native or external session ID.' },
    view: { type: 'string', enum: [...EVIDENCE_VIEWS] },
    seq: { type: 'integer', description: 'Non-negative event sequence, required for delta and step.' },
    baseSeq: {
      oneOf: [{ type: 'integer' }, { type: 'null' }],
      default: null,
      description: 'Non-negative baseline event sequence for delta. Use null to inspect without a baseline.',
    },
    fromSeq: { type: 'integer', description: 'Inclusive non-negative starting sequence for events.' },
    toSeq: { type: 'integer', description: 'Inclusive non-negative ending sequence for events.' },
    childSessionId: { type: 'string', description: 'Child session ID, required for fleet-branch.' },
    cursor: { type: 'integer', description: 'Non-negative nextCursor from the previous events or commands page.' },
    limit: { type: 'integer', default: DEFAULT_LIMIT, description: `Page size from 1 to ${MAX_LIMIT}.` },
    maxChars: {
      type: 'integer',
      default: DEFAULT_MAX_CHARS,
      description: `Serialized JSON size limit from ${MIN_MAX_CHARS} to ${MAX_MAX_CHARS}.`,
    },
  },
}

function isSequence(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

function sequence(value: unknown, field: string): number {
  if (!isSequence(value)) throw new Error(`${field} must be a non-negative safe integer`)
  return value
}

function optionalSequence(value: unknown, field: string): number | undefined {
  return value === undefined ? undefined : sequence(value, field)
}

function integerInRange(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${field} must be an integer from ${min} to ${max}`)
  }
  return value
}

function evidenceReader(
  deps: InspectEvidenceDeps,
  args: Record<string, unknown>,
  sessionId: string,
  view: EvidenceView,
  limit: number,
  cursor: number | undefined,
) {
  switch (view) {
    case 'delta': {
      const seq = sequence(args.seq, 'seq')
      const baseSeq = args.baseSeq == null ? null : sequence(args.baseSeq, 'baseSeq')
      return (signal?: AbortSignal) => deps.deltaOf(sessionId, seq, baseSeq, signal)
    }
    case 'step': {
      const seq = sequence(args.seq, 'seq')
      return (signal?: AbortSignal) => deps.stepOf(sessionId, seq, signal)
    }
    case 'events': {
      const fromSeq = optionalSequence(args.fromSeq, 'fromSeq')
      const toSeq = optionalSequence(args.toSeq, 'toSeq')
      if (fromSeq !== undefined && toSeq !== undefined && fromSeq > toSeq) throw new Error('fromSeq must be at most toSeq')
      return (signal?: AbortSignal) => deps.eventsOf(sessionId, {
        limit,
        ...(fromSeq === undefined ? {} : { fromSeq }),
        ...(toSeq === undefined ? {} : { toSeq }),
        ...(cursor === undefined ? {} : { cursor }),
      }, signal)
    }
    case 'commands': {
      return (signal?: AbortSignal) => deps.commandsOf(sessionId, { limit, ...(cursor === undefined ? {} : { beforeSeq: cursor }) }, signal)
    }
    case 'fleet-branch': {
      const childSessionId = args.childSessionId
      if (!isRequestSessionId(childSessionId)) throw new Error('A valid childSessionId is required for fleet-branch')
      return (signal?: AbortSignal) => deps.fleetBranchOf(sessionId, childSessionId, signal)
    }
  }
}

function checkAbort(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw Object.assign(new Error('Evidence inspection aborted'), { name: 'AbortError' })
}

interface JsonBudget {
  remaining: number
  truncated: boolean
  ancestors: Set<object>
}

function omit(budget: JsonBudget): string | undefined {
  budget.truncated = true
  return undefined
}

function ownValue(object: object, key: string | number): unknown {
  return Object.getOwnPropertyDescriptor(object, key)?.value
}

function spend(text: string, budget: JsonBudget): string | undefined {
  const bytes = Buffer.byteLength(text)
  if (bytes > budget.remaining) return omit(budget)
  budget.remaining -= bytes
  return text
}

function stringWithin(value: string, budget: JsonBudget): string | undefined {
  const available = budget.remaining - 2
  if (available < 0) return omit(budget)
  if (value.length <= available) {
    const full = JSON.stringify(value)
    if (Buffer.byteLength(full) <= budget.remaining) return spend(full, budget)
  }

  budget.truncated = true
  let low = 0
  let high = Math.min(value.length, available)
  let clipped = '""'
  while (low < high) {
    const end = Math.ceil((low + high) / 2)
    const prefix = value.slice(0, end).replace(/[\uD800-\uDBFF]$/u, '')
    const encoded = JSON.stringify(prefix)
    if (Buffer.byteLength(encoded) <= budget.remaining) {
      low = end
      clipped = encoded
    } else {
      high = end - 1
    }
  }
  return spend(clipped, budget)
}

function arrayWithin(value: readonly unknown[], budget: JsonBudget): string {
  const items: string[] = []
  for (let index = 0; index < value.length; index++) {
    const separator = index === 0 ? 0 : 1
    budget.remaining -= separator
    const item = jsonWithin(ownValue(value, index), budget) ?? spend('null', budget)
    if (item === undefined) {
      budget.remaining += separator
      break
    }
    items.push(item)
  }
  return `[${items.join(',')}]`
}

function objectWithin(value: object, budget: JsonBudget): string {
  const fields: string[] = []
  for (const key of Object.keys(value)) {
    const punctuation = fields.length === 0 ? 1 : 2
    if (budget.remaining < punctuation + 3) {
      omit(budget)
      break
    }
    if (key.length + punctuation + 3 > budget.remaining) {
      omit(budget)
      continue
    }
    const name = JSON.stringify(key)
    const cost = Buffer.byteLength(name) + punctuation
    if (cost >= budget.remaining) {
      omit(budget)
      continue
    }
    budget.remaining -= cost
    const item = jsonWithin(ownValue(value, key), budget)
    if (item === undefined) budget.remaining += cost
    else fields.push(`${name}:${item}`)
  }
  return `{${fields.join(',')}}`
}

function jsonWithin(value: unknown, budget: JsonBudget): string | undefined {
  if (typeof value === 'string') return stringWithin(value, budget)
  if (value === null || typeof value === 'boolean') return spend(JSON.stringify(value), budget)
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return spend(JSON.stringify(value), budget)
  if (typeof value !== 'object' || budget.ancestors.has(value) || budget.ancestors.size >= MAX_JSON_DEPTH) return omit(budget)
  if (budget.remaining < 2) return omit(budget)

  const remaining = budget.remaining
  budget.ancestors.add(value)
  budget.remaining -= 2
  let result: string | undefined
  try {
    if (Array.isArray(value)) {
      result = arrayWithin(value, budget)
    } else {
      const prototype: unknown = Object.getPrototypeOf(value)
      if (prototype === null || prototype === Object.prototype) result = objectWithin(value, budget)
    }
  } catch {
    result = undefined
  } finally {
    budget.ancestors.delete(value)
  }
  if (result !== undefined) return result
  budget.remaining = remaining
  return omit(budget)
}

export function createInspectEvidenceTool(deps: InspectEvidenceDeps) {
  return {
    name: INSPECT_EVIDENCE_TOOL_NAME,
    description: 'Inspect bounded session evidence for a context delta, step, events, commands, or a child branch. '
      + 'If a page is truncated, retry at the same cursor with a smaller limit before following nextCursor.',
    parameters,
    output: {
      schema: {
        type: 'object' as const,
        required: ['ok', 'sessionId', 'view', 'truncated'],
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' as const },
          sessionId: { type: 'string' as const },
          view: { type: 'string' as const, enum: [...EVIDENCE_VIEWS] },
          truncated: { type: 'boolean' as const },
          data: {},
          total: { type: 'integer' as const },
          nextCursor: { type: 'integer' as const },
          error: { type: 'string' as const },
        },
      },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
    },
    isConcurrencySafe: () => true,
    timeoutMs: 15_000,
    async execute(raw: unknown, exec: { signal?: AbortSignal }): Promise<Record<string, unknown>> {
      const { signal } = exec
      checkAbort(signal)
      const args = asRecord(raw)
      if (args === null) throw new Error('Evidence inspection arguments must be an object')
      if (Object.keys(args).some(key => !Object.hasOwn(parameters.properties, key))) throw new Error('Unknown evidence inspection argument')
      const { sessionId, limit = DEFAULT_LIMIT, maxChars = DEFAULT_MAX_CHARS } = args
      if (!isRequestSessionId(sessionId)) throw new Error('A valid sessionId is required')
      const view = EVIDENCE_VIEWS.find(candidate => candidate === args.view)
      if (view === undefined) throw new Error('A valid evidence view is required')

      const size = integerInRange(maxChars, 'maxChars', MIN_MAX_CHARS, MAX_MAX_CHARS)
      const pageSize = integerInRange(limit, 'limit', 1, MAX_LIMIT)
      const failure = { ok: false, error: 'evidence_unavailable', sessionId, view, truncated: false }
      if (sessionId.length > size || Buffer.byteLength(JSON.stringify(failure)) > size) {
        throw new Error('sessionId is too long for maxChars')
      }
      const paged = view === 'events' || view === 'commands'
      const cursor = paged ? optionalSequence(args.cursor, 'cursor') : undefined
      const read = evidenceReader(deps, args, sessionId, view, pageSize, cursor)
      let evidence: Record<string, unknown> | EvidencePage | null
      try {
        evidence = await read(signal)
      } catch {
        return failure
      } finally {
        checkAbort(signal)
      }
      if (evidence === null) return { ...failure, error: 'evidence_not_found' }

      const total = paged ? ownValue(evidence, 'total') : undefined
      const nextCursor = paged ? ownValue(evidence, 'nextCursor') : undefined
      const response = {
        ok: true,
        sessionId,
        view,
        truncated: false,
        data: null,
        ...(isSequence(total) ? { total } : {}),
        ...(isSequence(nextCursor) ? { nextCursor } : {}),
      }
      const value = paged ? ownValue(evidence, 'items') : evidence
      const reserved = paged ? { ...response, nextCursor: Number.MAX_SAFE_INTEGER } : response
      const remaining = size - Buffer.byteLength(JSON.stringify(reserved))
      if (remaining < 0) throw new Error('sessionId is too long for maxChars')
      const budget = { remaining: remaining + 4, truncated: false, ancestors: new Set<object>() }
      const encoded = jsonWithin(value, budget)
      const data: unknown = encoded === undefined ? null : JSON.parse(encoded)
      const result = { ...response, truncated: budget.truncated, data }
      if (!paged || !Array.isArray(value) || !Array.isArray(data)) return result
      if (view === 'events' && budget.truncated) {
        const unanchored = data.findIndex(row => !isSequence(asRecord(row)?.seq))
        if (unanchored >= 0) data.length = unanchored
        if (data.length === 0) return { ...failure, error: 'max_chars_too_small', truncated: true }
      }
      if (data.length === 0 || data.length >= value.length) return result
      if (view === 'events') return { ...result, nextCursor: (cursor ?? 0) + data.length }
      const item = asRecord(ownValue(value, data.length - 1))
      const beforeSeq = item === null ? undefined : ownValue(item, 'seq')
      return isSequence(beforeSeq) ? { ...result, nextCursor: beforeSeq } : result
    },
  }
}
