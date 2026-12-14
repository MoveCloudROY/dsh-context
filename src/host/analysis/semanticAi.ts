import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { asPlainObject, stringOf } from '../../shared/decode'
import { makeFoldCache, type FoldCache } from '../foldCache'
import type { ColdReadGate } from '../coldRead'
import { makeColdReadGate } from '../coldRead'
import type { ExternalTopology } from '../external/topology'
import { failure, isRequestSessionId, leaseOf, mountPostRoute, observeOf, readBody, reply, revisionOf, type ObserveSession } from '../postRoute'
import { asRecord } from '../record'
import { serviceIdentityOf } from '../serviceIdentity'
import { analyzeSemantics, buildSemanticDigest, type SemanticsAnalysis } from './semantics'

export const ANALYSIS_SEMANTIC_ROUTE = '/api/dsh-context/analysis/semantic'

export interface SemanticAiCategory {
  id: string
  label: string
  color: string
  description?: string
  tokens: number
  reasoningTokens: number
  steps: number
  share: number
}

export interface SemanticAiInteractionTag {
  index: number
  categoryId: string
  reason?: string
}

export interface SemanticAiStepTag {
  seq: number
  categoryId: string
  reason?: string
}

export interface SemanticAiResponse {
  status: 'ok' | 'no-model' | 'parse-failed' | 'llm-error'
  sessionId: string
  prompt: string
  cached: boolean
  digestBytes: number
  provider?: string
  model?: string
  error?: string
  categories: SemanticAiCategory[]
  interactions: SemanticAiInteractionTag[]
  steps: SemanticAiStepTag[]
}

interface LlmProviderLike {
  id: string
  name?: string
}

interface LlmModelLike {
  id: string
  name?: string
}

interface LlmPreparedLike {
  config?: Record<string, unknown>
  stream?: (options: Record<string, unknown>) => AsyncIterable<unknown>
}

interface LlmServiceLike {
  listProviders?: () => LlmProviderLike[]
  listModels?: (provider: string) => Promise<LlmModelLike[]>
  prepareCall?: (config: Record<string, unknown>, signal?: AbortSignal) => Promise<LlmPreparedLike>
  stream?: (options: Record<string, unknown>) => AsyncIterable<unknown>
}

interface DefaultModelServiceLike {
  currentSelection?: () => { provider?: string; model?: string } | undefined
}

interface CachedSemanticAi {
  revision: string
  persistence: unknown
  response: SemanticAiResponse
  bytes: number
}

export interface SemanticAiRouteOptions {
  coldReads?: ColdReadGate
  idleSweepMs?: number
  timeoutMs?: number
  observe?: (ctx: Context, topology: ExternalTopology | null) => ObserveSession | undefined
  prepare?: (sessionId: string) => Promise<ExternalTopology | undefined>
}

const PALETTE = ['#0d9488', '#d97706', '#2563eb', '#dc2626', '#7c3aed', '#0891b2', '#65a30d', '#db2777', '#64748b']
const MAX_PROMPT_LEN = 400
const MAX_CATEGORIES = 8
const MAX_CACHE_BYTES = 4 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 45_000
const READ_OPTIONS = { projectionMode: 'none' } as const

const SYSTEM_PROMPT = [
  'You classify an AI coding agent session into semantic categories requested by the user.',
  'Reply with ONLY valid JSON matching this schema (no prose, no markdown fences):',
  '{"categories":[{"id":"short_slug","label":"Concise Label","description":"Brief criterion"}],'
    + '"interactions":[{"index":1,"categoryId":"short_slug","reason":"short reason"}],'
    + '"steps":[{"seq":10,"categoryId":"short_slug","reason":"short reason"}]}',
  'Rules:',
  '- Create 2 to 6 clear, mutually exclusive categories matching the user criteria (use the same language as the user prompt).',
  '- Assign every listed interaction index to one categoryId.',
  '- Assign listed step seqs when steps span multiple categories; unassigned steps inherit their interaction category.',
  '- Keep labels concise (<= 24 chars) and reasons concise (<= 80 chars).',
].join('\n')

function sessionRouteOf(events: readonly unknown[]): { provider: string; model: string } | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const row = asPlainObject(events[i])
    if (row?.type !== 'request/header') continue
    const data = asPlainObject(row.data)
    const config = asPlainObject(asPlainObject(data?.header)?.config)
    const provider = stringOf(config?.provider) ?? stringOf(data?.provider)
    const model = stringOf(config?.model) ?? stringOf(data?.model)
    if (provider !== undefined && model !== undefined) return { provider, model }
  }
  return null
}

interface OptionalServices {
  llm: LlmServiceLike
  agentDefaultModel: DefaultModelServiceLike
}

function serviceOf<K extends keyof OptionalServices>(ctx: Context, name: K): OptionalServices[K] | undefined {
  return (ctx as unknown as { get: (key: string) => unknown }).get(name) as OptionalServices[K] | undefined
}

async function hasModel(llm: LlmServiceLike, provider: string, model: string): Promise<boolean> {
  if (typeof llm.listModels !== 'function') return true
  try {
    const models = await llm.listModels(provider)
    return Array.isArray(models) && models.some(item => item.id === model)
  } catch {
    return false
  }
}

async function resolveRoute(
  ctx: Context,
  llm: LlmServiceLike,
  logged: { provider: string; model: string } | null,
  explicit: { provider?: string; model?: string },
): Promise<{ provider: string; model: string } | null> {
  if (explicit.provider !== undefined && explicit.model !== undefined) {
    return { provider: explicit.provider, model: explicit.model }
  }
  const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : []
  const providerIds = new Set(providers.map(p => p.id).filter(id => typeof id === 'string' && id !== ''))
  const defaultSvc = serviceOf(ctx, 'agentDefaultModel')
  const def = defaultSvc?.currentSelection?.()
  if (typeof def?.provider === 'string' && def.provider !== '' && typeof def.model === 'string' && def.model !== '') {
    if (providerIds.size === 0 || providerIds.has(def.provider)) {
      if (await hasModel(llm, def.provider, def.model)) return { provider: def.provider, model: def.model }
    }
  }
  if (logged !== null && (providerIds.size === 0 || providerIds.has(logged.provider))) {
    if (await hasModel(llm, logged.provider, logged.model)) return logged
  }
  for (const provider of providers) {
    if (typeof provider.id !== 'string' || provider.id === '' || typeof llm.listModels !== 'function') continue
    try {
      const models = await llm.listModels(provider.id)
      const first = models.find(m => typeof m.id === 'string' && m.id !== '')
      if (first !== undefined) return { provider: provider.id, model: first.id }
    } catch {
      continue
    }
  }
  return null
}

async function invokeLlm(
  llm: LlmServiceLike,
  route: { provider: string; model: string },
  userPrompt: string,
  digest: string,
  timeoutMs: number,
): Promise<string> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, timeoutMs)
  ;(timer as { unref?: () => void }).unref?.()
  try {
    const input = `User semantic criteria:\n${userPrompt}\n\nSession digest:\n${digest}`
    const messages = [{ role: 'user', content: [{ type: 'text', text: input }] }]
    let stream: AsyncIterable<unknown>
    if (typeof llm.prepareCall === 'function') {
      const prepared = await llm.prepareCall({ provider: route.provider, model: route.model, maxTokens: 1600 }, controller.signal)
      const callStream = prepared.stream ?? llm.stream?.bind(llm)
      if (typeof callStream !== 'function') throw new Error('llm stream unavailable')
      stream = callStream({
        provider: route.provider,
        model: route.model,
        maxTokens: 1600,
        ...(prepared.config ?? {}),
        system: SYSTEM_PROMPT,
        messages,
        signal: controller.signal,
      })
    } else if (typeof llm.stream === 'function') {
      stream = llm.stream({
        provider: route.provider,
        model: route.model,
        maxTokens: 1600,
        system: SYSTEM_PROMPT,
        messages,
        signal: controller.signal,
      })
    } else {
      throw new Error('llm stream unavailable')
    }

    let text = ''
    for await (const rawChunk of stream) {
      const chunk = asPlainObject(rawChunk)
      if (chunk === null) continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        text += chunk.text
      } else if (chunk.type === 'block-end') {
        const block = asPlainObject(chunk.block)
        if (text === '' && block?.type === 'text' && typeof block.text === 'string') text += block.text
      } else if (chunk.type === 'finish') {
        const reason = asPlainObject(chunk.reason)
        if (reason?.kind === 'error' || reason?.kind === 'aborted') {
          const failureObj = asPlainObject(reason.failure)
          throw new Error(stringOf(failureObj?.message) ?? `llm ${reason.kind}`)
        }
      }
    }
    return text.trim()
  } finally {
    clearTimeout(timer)
  }
}

export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return asPlainObject(JSON.parse(cleaned.slice(start, end + 1)))
  } catch {
    return null
  }
}

export function buildSemanticAiResult(
  sessionId: string,
  prompt: string,
  digestBytes: number,
  route: { provider: string; model: string },
  semantics: SemanticsAnalysis,
  parsed: Record<string, unknown>,
): SemanticAiResponse | null {
  const rawCats = parsed.categories
  if (!Array.isArray(rawCats) || rawCats.length === 0) return null
  const categories = new Map<string, SemanticAiCategory>()
  for (const item of rawCats) {
    if (categories.size >= MAX_CATEGORIES) break
    const row = asPlainObject(item)
    const id = stringOf(row?.id)?.slice(0, 40)
    const label = stringOf(row?.label)?.slice(0, 32)
    if (id === undefined || label === undefined || categories.has(id)) continue
    const desc = stringOf(row?.description)?.slice(0, 120)
    categories.set(id, {
      id,
      label,
      color: PALETTE[categories.size % PALETTE.length],
      ...(desc === undefined ? {} : { description: desc }),
      tokens: 0,
      reasoningTokens: 0,
      steps: 0,
      share: 0,
    })
  }
  if (categories.size === 0) return null
  const fallbackId = [...categories.keys()][0]

  const interactionMap = new Map<number, SemanticAiInteractionTag>()
  if (Array.isArray(parsed.interactions)) {
    for (const item of parsed.interactions) {
      const row = asPlainObject(item)
      const index = typeof row?.index === 'number' && Number.isSafeInteger(row.index) ? row.index : undefined
      const catId = stringOf(row?.categoryId)
      if (index === undefined || catId === undefined || !categories.has(catId)) continue
      const reason = stringOf(row?.reason)?.slice(0, 120)
      interactionMap.set(index, { index, categoryId: catId, ...(reason === undefined ? {} : { reason }) })
    }
  }

  const stepMap = new Map<number, SemanticAiStepTag>()
  if (Array.isArray(parsed.steps)) {
    for (const item of parsed.steps) {
      const row = asPlainObject(item)
      const seq = typeof row?.seq === 'number' && Number.isSafeInteger(row.seq) ? row.seq : undefined
      const catId = stringOf(row?.categoryId)
      if (seq === undefined || catId === undefined || !categories.has(catId)) continue
      const reason = stringOf(row?.reason)?.slice(0, 120)
      stepMap.set(seq, { seq, categoryId: catId, ...(reason === undefined ? {} : { reason }) })
    }
  }

  const interactions: SemanticAiInteractionTag[] = semantics.interactions.map(seg => (
    interactionMap.get(seg.index) ?? { index: seg.index, categoryId: fallbackId }
  ))
  const interactionCategory = new Map(interactions.map(item => [item.index, item.categoryId]))
  const steps: SemanticAiStepTag[] = semantics.steps.map((step) => {
    const direct = stepMap.get(step.seq)
    if (direct !== undefined) return direct
    return { seq: step.seq, categoryId: interactionCategory.get(step.interactionIndex) ?? fallbackId }
  })

  let totalTokens = 0
  let totalSteps = 0
  if (semantics.steps.length > 0 && semantics.steps.length === semantics.stepCount) {
    const stepCat = new Map(steps.map(s => [s.seq, s.categoryId]))
    for (const step of semantics.steps) {
      const bucket = categories.get(stepCat.get(step.seq) as string) as SemanticAiCategory
      bucket.tokens += step.tokens
      bucket.reasoningTokens += step.reasoningTokens
      bucket.steps++
      totalTokens += step.tokens
      totalSteps++
    }
  } else {
    for (const seg of semantics.interactions) {
      const bucket = categories.get(interactionCategory.get(seg.index) as string) as SemanticAiCategory
      bucket.tokens += seg.tokens
      bucket.reasoningTokens += seg.reasoningTokens
      bucket.steps += seg.steps
      totalTokens += seg.tokens
      totalSteps += seg.steps
    }
  }

  const denom = totalTokens > 0 ? totalTokens : Math.max(1, totalSteps)
  const useTokens = totalTokens > 0
  for (const cat of categories.values()) {
    cat.share = totalSteps === 0 ? 0 : (useTokens ? cat.tokens : cat.steps) / denom
  }

  return {
    status: 'ok',
    sessionId,
    prompt,
    cached: false,
    digestBytes,
    provider: route.provider,
    model: route.model,
    categories: [...categories.values()],
    interactions,
    steps,
  }
}

function emptyAiResponse(
  status: Exclude<SemanticAiResponse['status'], 'ok'>,
  sessionId: string,
  prompt: string,
  digestBytes: number,
  extra: Pick<SemanticAiResponse, 'provider' | 'model' | 'error'> = {},
): SemanticAiResponse {
  return { status, sessionId, prompt, cached: false, digestBytes, ...extra, categories: [], interactions: [], steps: [] }
}

function cacheKeyOf(sessionId: string, prompt: string, provider: string, model: string): string {
  return createHash('sha256').update(JSON.stringify([sessionId, prompt.trim().toLowerCase(), provider, model])).digest('base64url')
}

export function watchSemanticAiChannel(ctx: Context, options: SemanticAiRouteOptions = {}): void {
  const coldReads = options.coldReads ?? makeColdReadGate()
  const observer = options.observe ?? observeOf
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const cache: FoldCache<CachedSemanticAi> = makeFoldCache<CachedSemanticAi>(ctx, {
    maxEntries: 32,
    maxBytes: MAX_CACHE_BYTES,
    bytesOf: entry => entry.bytes,
    ...(options.idleSweepMs === undefined ? {} : { idleMs: options.idleSweepMs }),
  })

  mountPostRoute({
    ctx,
    deps: ['connection'],
    path: ANALYSIS_SEMANTIC_ROUTE,
    label: 'dsh-context: semantic ai analysis route',
    handler: c => async (request) => {
      const read = await readBody(request)
      if (!read.ok) return read.response
      const body = asRecord(read.body)
      const sessionId = body?.sessionId
      if (!isRequestSessionId(sessionId)) return failure('dsh-context/bad-request', 'missing or invalid sessionId')
      const prompt = stringOf(body?.prompt)?.trim()
      if (prompt === undefined || prompt.length === 0 || prompt.length > MAX_PROMPT_LEN) {
        return failure('dsh-context/bad-request', 'missing or invalid semantic prompt')
      }
      const explicitProvider = stringOf(body?.provider)
      const explicitModel = stringOf(body?.model)
      if ((explicitProvider === undefined) !== (explicitModel === undefined)) {
        return failure('dsh-context/bad-request', 'provider and model must be supplied together')
      }
      const force = body?.force === true
      cache.touch()
      try {
        const topology = await options.prepare?.(sessionId)
        const observe = observer(c, topology ?? null)
        if (observe === undefined) return reply({ ok: true, value: null })
        const persistence = serviceIdentityOf(c.get('sessionPersistence')) ?? null
        const loaded = await coldReads.admit(async () => {
          const observed = await observe(sessionId, READ_OPTIONS)
          const release = leaseOf(observed)
          try {
            const record = asRecord(observed)
            const events = record?.events
            if (!Array.isArray(events)) return null
            const revision = revisionOf(observed)
            const loggedRoute = sessionRouteOf(events)
            const semantics = analyzeSemantics(events)
            const digest = buildSemanticDigest(semantics)
            return { loggedRoute, revision, semantics, digest, digestBytes: Buffer.byteLength(digest, 'utf8') }
          } finally {
            release()
          }
        })
        if (loaded === null || loaded === undefined) return reply({ ok: true, value: null })

        const llm = serviceOf(c, 'llm')
        const route = llm === undefined
          ? null
          : await resolveRoute(c, llm, loaded.loggedRoute, { provider: explicitProvider, model: explicitModel })
        if (llm === undefined || route === null) {
          return reply({ ok: true, value: emptyAiResponse('no-model', sessionId, prompt, loaded.digestBytes) })
        }

        const cacheKey = cacheKeyOf(sessionId, prompt, route.provider, route.model)
        if (!force && loaded.revision !== undefined) {
          const hit = cache.get(cacheKey, entry => entry.revision === loaded.revision && entry.persistence === persistence)
          if (hit !== undefined) {
            return reply({ ok: true, value: { ...hit.response, cached: true } })
          }
        }

        let rawOutput: string
        try {
          rawOutput = await invokeLlm(llm, route, prompt, loaded.digest, timeoutMs)
        } catch (error) {
          return reply({
            ok: true,
            value: emptyAiResponse('llm-error', sessionId, prompt, loaded.digestBytes, {
              provider: route.provider,
              model: route.model,
              error: error instanceof Error ? error.message : String(error),
            }),
          })
        }

        const parsed = extractJsonObject(rawOutput)
        const response = parsed === null
          ? null
          : buildSemanticAiResult(sessionId, prompt, loaded.digestBytes, route, loaded.semantics, parsed)
        if (response === null) {
          return reply({
            ok: true,
            value: emptyAiResponse('parse-failed', sessionId, prompt, loaded.digestBytes, {
              provider: route.provider,
              model: route.model,
            }),
          })
        }

        if (loaded.revision !== undefined) {
          const bytes = JSON.stringify(response).length * 2
          cache.set(cacheKey, { revision: loaded.revision, persistence, response, bytes })
          cache.touch()
        }
        return reply({ ok: true, value: response })
      } catch (error) {
        return failure('gateway/internal', error instanceof Error ? error.message : String(error))
      }
    },
  })
}
