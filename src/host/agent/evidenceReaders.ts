import type { Context } from '@deepseek-ai/cordis'
import { stringOf } from '../../shared/decode'
import { isExternalSessionId, parseExternalSessionId } from '../../shared/external'
import type { HeaderRecord, RequestRecord, TimingSpan } from '../../shared/types'
import type { ColdReadGate } from '../coldRead'
import type { ColdTimelineStates } from '../coldTimeline'
import { commandPageOf } from '../commandPages'
import type { CostSource } from '../cost'
import { deltaOf, headersOfState } from '../delta'
import type { DetailChannelGate } from '../detail'
import type { DetailShadow } from '../detailShadow'
import type { ExternalTopology } from '../external/topology'
import { fleetBranchOfEvents, fleetDetailOfEvents } from '../fleet'
import type { TimelineState } from '../foldState'
import { countsOf, eventsOf } from '../foldWire'
import { optionalNumOf } from '../overviewDecode'
import { leaseOf, revisionOf, type ObserveSession } from '../postRoute'
import { asRecord } from '../record'
import type { DiagnoseSessionDeps, DiagnoseSessionFacts } from './diagnoseSessionTool'
import type { InspectEvidenceDeps } from './inspectEvidenceTool'

export interface EvidenceReaderOptions {
  ctx: Context
  coldReads: ColdReadGate
  observe: (ctx: Context, topology: ExternalTopology | null) => ObserveSession | undefined
  prepare: (sessionId: string) => Promise<ExternalTopology | undefined>
  shadow: Pick<DetailShadow, 'stateOf'>
  coldStates: ColdTimelineStates
  gate: Pick<DetailChannelGate, 'stateOf'>
  resolve: (name: string) => string | undefined
  pricing: Pick<CostSource, 'usd'>
}

type Observation = NonNullable<Awaited<ReturnType<DiagnoseSessionDeps['observe']>>> & { inheritedEventCount: number }
type State = { state: TimelineState; headers?: HeaderRecord[]; header?: Record<string, unknown>; session?: object }

function defined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T
}

function factsOf({ state, header }: State, pricing: EvidenceReaderOptions['pricing']): DiagnoseSessionFacts {
  const { timing, requests, contextWindow } = state
  const { steps, turns, compactions, prunes, injects, modelSwitches } = countsOf(state)
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let surfaceTokens = 0
  let hasUsage = false
  let peak = 0
  let previous = 0
  const topSpikes: NonNullable<DiagnoseSessionFacts['topSpikes']>[number][] = []
  for (const [index, item] of requests.entries()) {
    const request = item as RequestRecord
    if (request.prompt !== undefined || request.output !== undefined) hasUsage = true
    inputTokens += request.prompt ?? 0
    outputTokens += request.output ?? 0
    cacheReadTokens += request.cacheRead ?? 0
    surfaceTokens += request.total
    peak = Math.max(peak, request.prompt ?? request.total)
    const deltaTokens = request.total - previous
    previous = request.total
    if (deltaTokens > 0) {
      topSpikes.push({ step: request.step ?? index + 1, seq: request.seq, deltaTokens, totalTokens: request.total })
      topSpikes.sort((a, b) => b.deltaTokens - a.deltaTokens)
      if (topSpikes.length > 8) topSpikes.pop()
    }
  }
  const toolTokens = new Map<string, number>()
  for (const nodes of [state.surface, state.archived]) {
    for (const node of nodes) {
      if (node.tool !== undefined) toolTokens.set(node.tool, (toolTokens.get(node.tool) ?? 0) + node.tokens)
    }
  }
  const topTools = Object.entries(state.toolTally ?? {}).map(([name, calls]) => defined({
    name, calls, tokens: toolTokens.get(name), ms: timing?.tools[name]?.ms,
  })).sort((a, b) => b.calls - a.calls || (b.tokens ?? 0) - (a.tokens ?? 0)).slice(0, 8)
  return defined({
    title: stringOf(header?.title),
    cwd: stringOf(header?.cwd),
    model: state.model,
    provider: state.provider,
    steps,
    turns,
    compactions,
    prunes,
    injects,
    modelSwitches,
    totalTokens: hasUsage ? inputTokens + outputTokens : surfaceTokens,
    inputTokens: hasUsage ? inputTokens : undefined,
    outputTokens: hasUsage ? outputTokens : undefined,
    cacheReadTokens: hasUsage ? cacheReadTokens : undefined,
    costUsd: pricing.usd(state.cost) ?? undefined,
    peakOccupancy: contextWindow !== undefined && contextWindow > 0
      ? Math.max(0, Math.min(100, Math.round(peak / contextWindow * 1000) / 10)) : undefined,
    activeMs: timing === undefined ? undefined : Math.max(0, timing.wallMs - (timing.idleMs ?? 0)),
    toolBusyMs: timing?.toolBusyMs,
    waitMs: timing?.ttftMs,
    decodeMs: timing?.genMs,
    topTools,
    topSpikes,
  })
}

function preview(value: unknown, max: number): string | undefined {
  return typeof value === 'string' ? value.slice(0, max) : undefined
}

function textOf(content: unknown, type: string): string | undefined {
  if (!Array.isArray(content)) return undefined
  let text = ''
  for (const entry of content) {
    const block = asRecord(entry)
    if (block?.type !== type) continue
    text += preview(block.text, 1200 - text.length) ?? ''
    if (text.length >= 1200) break
  }
  return stringOf(text)
}

function stepEvidence(events: readonly unknown[], state: TimelineState, seq: number): Record<string, unknown> | null {
  const anchor = events.findIndex(event => asRecord(event)?.seq === seq)
  if (anchor < 0) return null
  let from = anchor
  let priorResponse = -1
  while (from > 0) {
    const type = asRecord(events[from])?.type
    if (type === 'step/start') break
    if (type === 'assistant/message' && priorResponse < 0) priorResponse = from
    if (asRecord(events[from - 1])?.type === 'step/end') break
    from--
  }
  if (asRecord(events[from])?.type !== 'step/start' && priorResponse >= 0) from = priorResponse
  const toolCalls: Record<string, unknown>[] = []
  const toolResults: Record<string, unknown>[] = []
  let begin: number | undefined
  let end: number | undefined
  let response: Record<string, unknown> | null = null
  for (let index = from; index < events.length; index++) {
    const event = asRecord(events[index])
    const data = asRecord(event?.data)
    if (event === null) continue
    if (event.type === 'step/start') {
      if (index > from) break
      begin = optionalNumOf(event.time)
    }
    if (event.type === 'step/end') {
      end = optionalNumOf(event.time)
      break
    }
    if (event.type === 'assistant/message') {
      if (response !== null) break
      response = event
    }
    if (data === null) continue
    if (event.type === 'tool/call') {
      toolCalls.push(defined({
        seq: event.seq,
        callId: stringOf(data.callId),
        name: stringOf(data.name),
        arguments: preview(data.arguments, 600),
      }))
    }
    if (event.type === 'tool/result') {
      const message = asRecord(data.message)
      const isError = message?.isError === true
      const error = isError ? asRecord(data.error) : null
      toolResults.push(defined({
        seq: event.seq,
        callId: stringOf(asRecord(message?.source)?.callId) ?? stringOf(message?.toolCallId),
        name: stringOf(message?.toolName),
        isError,
        text: textOf(message?.content, 'text'),
        error: error === null ? undefined : defined({
          code: stringOf(error.code), reason: preview(error.reason, 600),
        }),
      }))
    }
  }
  const request = state.requests.find(item => item.seq === response?.seq)
  if (request === undefined) return null
  const data = asRecord(response?.data)
  const content = asRecord(data?.message)?.content
  const usage = asRecord(data?.usage)
  const timing: TimingSpan[] = begin === undefined || end === undefined
    ? []
    : state.spans.filter(span => span.start >= begin && span.end <= end).map(span => defined(span))
  return defined({
    request: defined(request),
    usage: usage === null ? undefined : defined(usage),
    start: begin,
    end,
    timing,
    reasoning: textOf(content, 'reasoning'),
    text: textOf(content, 'text'),
    toolCalls,
    toolResults,
  })
}

function branchEvidence(child: Observation, childSessionId: string) {
  const events = child.inheritedEventCount === 0 ? child.events : child.events.slice(child.inheritedEventCount)
  const detail = fleetDetailOfEvents(events, 'preview', 0, parseExternalSessionId(childSessionId)?.hostId)
  let messages = 0
  let errors = 0
  for (const raw of events) {
    const event = asRecord(raw)
    const type = event?.type
    if (type === 'user/message' || type === 'assistant/message' || type === 'tool/result') messages++
    if (type === 'tool/result' && asRecord(asRecord(event?.data)?.message)?.isError === true) errors++
  }
  return defined({
    descriptor: detail.descriptor,
    prompt: detail.initialPrompt,
    closingSummary: detail.lastReply?.text,
    messageCount: messages,
    toolErrors: errors,
  })
}

export function createEvidenceReaders(options: EvidenceReaderOptions): { diagnose: DiagnoseSessionDeps; inspect: InspectEvidenceDeps } {
  const { ctx, coldReads, prepare, shadow, coldStates, gate, resolve, pricing } = options
  const observe = async (sessionId: string, signal?: AbortSignal): Promise<Observation | null> => {
    const topology = await prepare(sessionId)
    signal?.throwIfAborted()
    const observer = options.observe(ctx, topology ?? null)
    if (observer === undefined) return null
    const raw = await observer(sessionId, { projectionMode: 'none', ...(signal === undefined ? {} : { signal }) })
    const release = leaseOf(raw)
    let borrowed = false
    try {
      signal?.throwIfAborted()
      const observed = asRecord(raw)
      const events: unknown = observed?.events
      if (!Array.isArray(events)) return null
      const value = defined({
        events,
        revision: revisionOf(raw),
        isLive: observed?.source === 'live',
        inheritedEventCount: Math.max(0, Math.floor(optionalNumOf(observed?.inheritedEventCount) ?? 0)),
        header: asRecord(observed?.header) ?? undefined,
        release,
      })
      borrowed = true
      return value
    } finally {
      if (!borrowed) release()
    }
  }
  const withObservation = async <T>(
    sessionId: string, signal: AbortSignal | undefined, read: (entry: Observation) => T,
  ): Promise<T | null> => {
    return await coldReads.admit(async () => {
      signal?.throwIfAborted()
      const entry = await observe(sessionId, signal)
      if (entry === null) return null
      try {
        return read(entry)
      } finally {
        entry.release()
      }
    }) ?? null
  }
  const stateOf = async (sessionId: string, signal?: AbortSignal, commands = false): Promise<State | null> => {
    signal?.throwIfAborted()
    if (!isExternalSessionId(sessionId)) {
      const sessions = ctx.get('sessions') as { get?(id: string): unknown } | undefined
      const session = asRecord(sessions?.get?.(sessionId))
      if (session !== null) {
        const state = await shadow.stateOf(sessionId)
        signal?.throwIfAborted()
        if (state !== null && (!commands || state.commandsFloor === undefined)) {
          return defined({ state, session, header: asRecord(session.header) ?? undefined })
        }
      }
    }
    const entry = await coldStates.stateOf(sessionId, {
      trustedOnly: true, fullHistory: true, ...(signal === undefined ? {} : { signal }),
    })
    return entry === null ? null : defined(entry)
  }
  return {
    diagnose: {
      coldReads,
      observe,
      async factsOf(sessionId, signal) {
        try {
          const entry = await stateOf(sessionId, signal)
          return entry === null ? null : factsOf(entry, pricing)
        } catch {
          signal?.throwIfAborted()
          return null
        }
      },
    },
    inspect: {
      async deltaOf(sessionId, seq, baseSeq, signal) {
        const entry = await stateOf(sessionId, signal)
        if (entry === null) return null
        const headers = entry.headers ?? headersOfState(gate.stateOf(entry.session, 'contextHeaders'), resolve)
        const delta = deltaOf(entry.state, headers, { seq, baseSeq })
        return {
          addedCount: delta.items,
          addedTokens: delta.total,
          removedByCategory: delta.removedCounts,
          removedTokensByCategory: delta.tokenDown,
          addedNodes: [...delta.added].sort((a, b) => b.tokens - a.tokens).map(node => defined({
            seq: node.seq, category: node.cat, tokens: node.tokens, tool: node.tool, text: preview(node.text, 600),
          })),
        }
      },
      async stepOf(sessionId, seq, signal) {
        const entry = await stateOf(sessionId, signal)
        return entry === null ? null : await withObservation(sessionId, signal, ({ events }) => stepEvidence(events, entry.state, seq))
      },
      async eventsOf(sessionId, { fromSeq = 0, toSeq = Infinity, cursor = 0, limit }, signal) {
        const entry = await stateOf(sessionId, signal)
        if (entry === null) return null
        const events = eventsOf(entry.state).filter(event => event.seq >= fromSeq && event.seq <= toSeq)
        const end = cursor + limit
        return defined({
          items: events.slice(cursor, end).map(event => defined({ ...event })),
          total: events.length,
          nextCursor: end < events.length ? end : undefined,
        })
      },
      async commandsOf(sessionId, { beforeSeq, limit }, signal) {
        const entry = await stateOf(sessionId, signal, true)
        if (entry === null) return null
        const { commands, atStart, total } = commandPageOf(entry.state, beforeSeq, limit)
        return defined({
          items: commands.reverse().map(command => defined({
            ...command,
            durationMs: command.end === undefined ? undefined : command.end - command.start,
          })),
          total,
          nextCursor: atStart ? undefined : commands.at(-1)?.seq,
        })
      },
      async fleetBranchOf(sessionId, childSessionId, signal) {
        const parent = await withObservation(sessionId, signal, ({ events, inheritedEventCount }) =>
          fleetBranchOfEvents(events, childSessionId, inheritedEventCount, parseExternalSessionId(sessionId)?.hostId))
        if (parent === null) return null
        const child = await withObservation(childSessionId, signal, entry => branchEvidence(entry, childSessionId)).catch(() => {
          signal?.throwIfAborted()
          return null
        })
        return { childSessionId, ...parent, childAvailable: child !== null, ...child }
      },
    },
  }
}
