import { commandTool, markersOfText } from '../../shared/commands'
import { asPlainObject, stringOf } from '../../shared/decode'
import { estimateTextTokens } from '../../shared/estimate'
import { kindOfCall, parseCallArgs, pathOfArgs } from '../../shared/fileOps'
import { resultTextsOf } from '../foldCommands'
import { tokenCountOf } from '../foldMetering'
import { isInjection } from '../pricing'

export type SemanticCategory = 'progress' | 'rework' | 'explore' | 'waste'
export type InteractionIntent = 'goal' | 'correction' | 'verify' | 'deliver'

export interface SemanticBucketStat {
  tokens: number
  reasoningTokens: number
  steps: number
  share: number
}

export interface SemanticInteraction {
  index: number
  seq: number
  startSeq: number
  endSeq: number
  prompt: string
  intent: InteractionIntent
  category: SemanticCategory
  tokens: number
  reasoningTokens: number
  answerTokens: number
  steps: number
  toolCalls: number
  errors: number
  tools: string[]
  paths: string[]
  share: number
}

export interface SemanticStep {
  seq: number
  step?: number
  interactionIndex: number
  category: SemanticCategory
  tokens: number
  reasoningTokens: number
  answerTokens: number
  toolCalls: number
  errors: number
  tools: string[]
  paths: string[]
  snippet?: string
  errorSnippet?: string
}

export interface SemanticsAnalysis {
  totalTokens: number
  reasoningTokens: number
  answerTokens: number
  stepCount: number
  interactionCount: number
  effectiveShare: number
  reworkWasteShare: number
  digestBytes: number
  compactions: number[]
  categories: Record<SemanticCategory, SemanticBucketStat>
  interactions: SemanticInteraction[]
  steps: SemanticStep[]
}

interface PendingStep {
  seq: number
  step?: number
  interactionIndex: number
  tokens: number
  reasoningTokens: number
  answerTokens: number
  toolCalls: number
  errors: number
  reads: number
  writes: number
  verifies: number
  repeatedError: boolean
  tools: Set<string>
  paths: Set<string>
  snippet?: string
  errorSnippet?: string
}

interface ActiveInteraction {
  index: number
  seq: number
  startSeq: number
  endSeq: number
  prompt: string
  promptIntent: InteractionIntent | null
  tokens: number
  reasoningTokens: number
  answerTokens: number
  steps: number
  toolCalls: number
  errors: number
  reworkSteps: number
  exploreSteps: number
  wasteSteps: number
  progressSteps: number
  tools: Set<string>
  paths: Set<string>
}

interface CallInfo {
  name: string
  kind: 'read' | 'write' | 'verify' | 'other'
  path: string | null
  step: PendingStep
}

const MAX_INTERACTIONS = 256
const MAX_STEPS = 256
const MAX_COMPACTIONS = 64
const MAX_PROMPT_CHARS = 160
const MAX_SNIPPET_CHARS = 180
const MAX_STEP_TOOLS = 6
const MAX_STEP_PATHS = 6
const MAX_INTERACTION_ITEMS = 10
const MAX_PENDING_CALLS = 512

const NON_HUMAN_PREFIX = /^\s*<(?:paseo-system|task-notification|system-reminder|skill_content)\b/u
const USER_REQUEST_TAG = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/u
const CORRECTION_CUES = new RegExp(
  '\\b(?:fix|bug|error|wrong|actually|instead|still|broken|fail(?:ed|ing)?|revert|undo|retry|rework|not working|doesn\'t work|didn\'t work)\\b'
    + '|不对|错了|报错|错误|修复|排查|重新|改回|撤回|还是不行|没生效|有问题|死循环|返工|纠偏',
  'iu',
)
const VERIFY_CUES = new RegExp(
  '\\b(?:test|verify|check|benchmark|bench|regression|lint|typecheck|validate|audit|review)\\b'
    + '|验证|测试|回归|基准|检查|复核|审查|压测|对比',
  'iu',
)
const DELIVER_CUES = new RegExp(
  '\\b(?:commit|push|merge|release|summary|summarize|report|wrap up|pr|pull request|changelog|readme)\\b'
    + '|提交|推送|合并|发布|总结|汇总|整理报告|收尾|文档',
  'iu',
)
const VERIFY_CMD = new RegExp(
  '\\b(?:vitest|jest|pytest|tsc|eslint|oxlint|cargo\\s+test|go\\s+test'
    + '|pnpm\\s+(?:run\\s+)?(?:test|check|lint|typecheck|build)|npm\\s+(?:run\\s+)?(?:test|lint|build))\\b',
  'iu',
)

function integerOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function cleanText(raw: string, maxChars: number): string {
  const collapsed = raw.replace(/\s+/gu, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, Math.max(1, maxChars - 1))}…`
}

function humanUserTextOf(data: Record<string, unknown>): string | null {
  const message = asPlainObject(data.message)
  const source = asPlainObject(message?.source) ?? asPlainObject(data.source)
  if (isInjection(source)) return null
  const content = message?.content ?? data.content
  let raw = ''
  if (typeof content === 'string') {
    raw = content
  } else if (Array.isArray(content)) {
    const parts: string[] = []
    for (const entry of content) {
      const block = asPlainObject(entry)
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
    raw = parts.join('\n')
  }
  const trimmed = raw.trim()
  if (trimmed === '' || NON_HUMAN_PREFIX.test(trimmed)) return null
  const wrapped = USER_REQUEST_TAG.exec(trimmed)
  const effective = (wrapped?.[1] ?? trimmed).trim()
  if (effective === '' || NON_HUMAN_PREFIX.test(effective)) return null
  return cleanText(effective, MAX_PROMPT_CHARS)
}

function promptIntentOf(prompt: string, isFirst: boolean): InteractionIntent | null {
  if (CORRECTION_CUES.test(prompt)) return isFirst ? 'goal' : 'correction'
  if (DELIVER_CUES.test(prompt)) return 'deliver'
  if (VERIFY_CUES.test(prompt)) return 'verify'
  return isFirst ? 'goal' : null
}

function callKindOf(name: string, args: Record<string, unknown> | null): 'read' | 'write' | 'verify' | 'other' {
  const lower = name.toLowerCase()
  if (lower === 'view_file' || lower === 'grep_search' || lower === 'find_by_name' || lower === 'view_file_outline') return 'read'
  if (lower === 'replace_file_content' || lower === 'multi_replace_file_content' || lower === 'write_to_file') return 'write'
  if (commandTool(name) !== null) {
    const cmd = stringOf(args?.command) ?? stringOf(args?.cmd) ?? stringOf(args?.CommandLine) ?? ''
    if (VERIFY_CMD.test(cmd)) return 'verify'
    return 'other'
  }
  const op = kindOfCall(name, args)
  if (op === 'read' || op === 'search') return 'read'
  if (op === 'write') return 'write'
  return 'other'
}

function callPathOf(name: string, args: Record<string, unknown> | null): string | null {
  const explicit = stringOf(args?.AbsolutePath) ?? stringOf(args?.TargetFile)
    ?? stringOf(args?.Path) ?? stringOf(args?.file_path) ?? stringOf(args?.path)
  if (explicit !== undefined) return explicit
  return pathOfArgs(name, args)
}

function shellErrorOf(name: string, text: string): boolean {
  if (commandTool(name) === null || name === 'run_code') return false
  const markers = markersOfText(text)
  return markers.timedOut === true || markers.denied === true || markers.stopped === true
    || markers.signal !== undefined || (markers.exit !== undefined && markers.exit !== 0)
}

function errorSignatureOf(name: string, text: string): string {
  const line = /\S[^\r\n]*/u.exec(text)?.[0].toLowerCase().trim().slice(0, 80) ?? ''
  return `${name}\0${line}`
}

function addBounded(set: Set<string>, value: string, max: number): void {
  if (set.size < max) set.add(value)
}

function stepCategoryOf(step: PendingStep, interaction: ActiveInteraction, priorStepHadError: boolean): SemanticCategory {
  if (step.repeatedError || (step.errors >= 2 && step.writes === 0 && step.answerTokens < 120)) return 'waste'
  if (step.errors > 0 || interaction.promptIntent === 'correction' || (priorStepHadError && step.writes > 0)) return 'rework'
  if (step.writes === 0 && (step.reads > 0 || step.verifies > 0 || interaction.promptIntent === 'verify')) return 'explore'
  return 'progress'
}

function finalizeInteractionIntent(interaction: ActiveInteraction): InteractionIntent {
  if (interaction.promptIntent !== null) return interaction.promptIntent
  if (interaction.errors > 0 && (interaction.reworkSteps + interaction.wasteSteps) * 2 >= Math.max(1, interaction.steps)) {
    return 'correction'
  }
  if (interaction.exploreSteps > interaction.progressSteps && interaction.errors === 0) return 'verify'
  return 'goal'
}

function dominantCategoryOf(interaction: ActiveInteraction): SemanticCategory {
  const counts: [SemanticCategory, number][] = [
    ['waste', interaction.wasteSteps],
    ['rework', interaction.reworkSteps],
    ['explore', interaction.exploreSteps],
    ['progress', interaction.progressSteps],
  ]
  if (interaction.promptIntent === 'correction' && interaction.reworkSteps + interaction.wasteSteps > 0) {
    return interaction.wasteSteps > interaction.reworkSteps ? 'waste' : 'rework'
  }
  counts.sort((a, b) => b[1] - a[1])
  return counts[0][1] > 0 ? counts[0][0] : 'progress'
}

function emptyBucket(): SemanticBucketStat {
  return { tokens: 0, reasoningTokens: 0, steps: 0, share: 0 }
}

export function buildSemanticDigest(analysis: SemanticsAnalysis): string {
  const lines: string[] = []
  lines.push(`SESSION steps=${analysis.stepCount} totalTokens=${analysis.totalTokens} reasoningTokens=${analysis.reasoningTokens}`)
  lines.push('INTERACTIONS:')
  for (const item of analysis.interactions) {
    const tools = item.tools.slice(0, 4).join(',')
    const files = item.paths.slice(0, 3).map(p => p.split('/').slice(-2).join('/')).join(',')
    lines.push(
      `I${item.index} seq=${item.startSeq}-${item.endSeq} steps=${item.steps} tok=${item.tokens} cot=${item.reasoningTokens} err=${item.errors}`
        + `${tools ? ` tools=[${tools}]` : ''}${files ? ` files=[${files}]` : ''} prompt=${JSON.stringify(item.prompt)}`,
    )
  }
  if (analysis.steps.length > 0) {
    lines.push('STEPS:')
    const stride = analysis.steps.length > 80 ? Math.ceil(analysis.steps.length / 80) : 1
    for (let i = 0; i < analysis.steps.length; i += stride) {
      const s = analysis.steps[i]
      const tools = s.tools.slice(0, 3).join(',')
      const note = s.errorSnippet ?? s.snippet ?? ''
      lines.push(
        `S#${s.seq} I${s.interactionIndex} tok=${s.tokens} cot=${s.reasoningTokens} err=${s.errors}`
          + `${tools ? ` tools=[${tools}]` : ''}${note ? ` note=${JSON.stringify(note.slice(0, 100))}` : ''}`,
      )
    }
  }
  const text = lines.join('\n')
  return text.length > 22_000 ? `${text.slice(0, 22_000)}\n...` : text
}

export function analyzeSemantics(events: readonly unknown[]): SemanticsAnalysis {
  const interactions: ActiveInteraction[] = []
  const steps: SemanticStep[] = []
  const compactions: number[] = []
  const categories: Record<SemanticCategory, SemanticBucketStat> = {
    progress: emptyBucket(),
    rework: emptyBucket(),
    explore: emptyBucket(),
    waste: emptyBucket(),
  }
  const pendingCalls = new Map<string, CallInfo>()
  let activeInteraction: ActiveInteraction | null = null
  let activeStep: PendingStep | null = null
  let lastErrorSig = ''
  let priorStepHadError = false
  let totalTokens = 0
  let totalReasoning = 0
  let totalAnswer = 0
  let stepCount = 0

  const ensureInteraction = (seq: number): ActiveInteraction => {
    if (activeInteraction !== null) return activeInteraction
    const created: ActiveInteraction = {
      index: interactions.length + 1,
      seq,
      startSeq: seq,
      endSeq: seq,
      prompt: `#${interactions.length + 1}`,
      promptIntent: 'goal',
      tokens: 0,
      reasoningTokens: 0,
      answerTokens: 0,
      steps: 0,
      toolCalls: 0,
      errors: 0,
      reworkSteps: 0,
      exploreSteps: 0,
      wasteSteps: 0,
      progressSteps: 0,
      tools: new Set(),
      paths: new Set(),
    }
    interactions.push(created)
    activeInteraction = created
    return created
  }

  const flushStep = (): void => {
    if (activeStep === null) return
    const step = activeStep
    activeStep = null
    const owner = interactions[step.interactionIndex - 1]
    const category = stepCategoryOf(step, owner, priorStepHadError)
    priorStepHadError = step.errors > 0
    stepCount++
    totalTokens += step.tokens
    totalReasoning += step.reasoningTokens
    totalAnswer += step.answerTokens
    categories[category].tokens += step.tokens
    categories[category].reasoningTokens += step.reasoningTokens
    categories[category].steps++
    owner.tokens += step.tokens
    owner.reasoningTokens += step.reasoningTokens
    owner.answerTokens += step.answerTokens
    owner.steps++
    owner.toolCalls += step.toolCalls
    owner.errors += step.errors
    owner.endSeq = Math.max(owner.endSeq, step.seq)
    if (category === 'progress') owner.progressSteps++
    else if (category === 'rework') owner.reworkSteps++
    else if (category === 'explore') owner.exploreSteps++
    else owner.wasteSteps++
    for (const tool of step.tools) addBounded(owner.tools, tool, MAX_INTERACTION_ITEMS)
    for (const path of step.paths) addBounded(owner.paths, path, MAX_INTERACTION_ITEMS)
    const row: SemanticStep = {
      seq: step.seq,
      ...(step.step === undefined ? {} : { step: step.step }),
      interactionIndex: step.interactionIndex,
      category,
      tokens: step.tokens,
      reasoningTokens: step.reasoningTokens,
      answerTokens: step.answerTokens,
      toolCalls: step.toolCalls,
      errors: step.errors,
      tools: [...step.tools],
      paths: [...step.paths],
      ...(step.snippet === undefined ? {} : { snippet: step.snippet }),
      ...(step.errorSnippet === undefined ? {} : { errorSnippet: step.errorSnippet }),
    }
    if (steps.length === MAX_STEPS) steps.shift()
    steps.push(row)
  }

  for (const entry of events) {
    const row = asPlainObject(entry)
    const seq = integerOf(row?.seq)
    const type = stringOf(row?.type)
    const data = asPlainObject(row?.data)
    if (seq === undefined || type === undefined || data === null) continue

    if (type === 'compaction/summary' || type === 'compaction/prune' || type === 'context/compact') {
      if (compactions.length < MAX_COMPACTIONS) compactions.push(seq)
      continue
    }

    if (type === 'user/message') {
      const prompt = humanUserTextOf(data)
      if (prompt === null) continue
      flushStep()
      priorStepHadError = false
      lastErrorSig = ''
      const created: ActiveInteraction = {
        index: interactions.length + 1,
        seq,
        startSeq: seq,
        endSeq: seq,
        prompt,
        promptIntent: promptIntentOf(prompt, interactions.length === 0),
        tokens: 0,
        reasoningTokens: 0,
        answerTokens: 0,
        steps: 0,
        toolCalls: 0,
        errors: 0,
        reworkSteps: 0,
        exploreSteps: 0,
        wasteSteps: 0,
        progressSteps: 0,
        tools: new Set(),
        paths: new Set(),
      }
      interactions.push(created)
      activeInteraction = created
      continue
    }

    if (type === 'assistant/message') {
      flushStep()
      const owner = ensureInteraction(seq)
      const content = asPlainObject(data.message)?.content
      let reasoningText = ''
      let answerText = ''
      let estReasoning = 0
      let estAnswer = 0
      if (Array.isArray(content)) {
        for (const item of content) {
          const block = asPlainObject(item)
          if (typeof block?.text !== 'string' || block.text.trim() === '') continue
          if (block.type === 'reasoning') {
            if (reasoningText === '') reasoningText = block.text
            estReasoning += estimateTextTokens(block.text)
          } else if (block.type === 'text') {
            if (answerText === '') answerText = block.text
            estAnswer += estimateTextTokens(block.text)
          }
        }
      }
      const usage = asPlainObject(data.usage)
      const reportedReasoning = integerOf(tokenCountOf(usage?.reasoningTokens))
      const reportedOutput = integerOf(tokenCountOf(usage?.outputTokens))
      const reportedInput = integerOf(tokenCountOf(usage?.inputTokens))
      const reportedCacheRead = integerOf(tokenCountOf(usage?.cacheReadTokens))
      const reportedCacheWrite = integerOf(tokenCountOf(usage?.cacheWriteTokens))
      const reportedTotal = integerOf(tokenCountOf(usage?.totalTokens))
      const reasoningTokens = reportedReasoning !== undefined
        ? Math.min(reportedReasoning, reportedOutput ?? reportedReasoning)
        : estReasoning
      const answerTokens = estAnswer
      const outputOrEst = reportedOutput ?? (reasoningTokens + answerTokens)
      const promptUsage = (reportedInput ?? 0) + (reportedCacheRead ?? 0) + (reportedCacheWrite ?? 0)
      const hasPromptUsage = reportedInput !== undefined || reportedCacheRead !== undefined || reportedCacheWrite !== undefined
      const tokens = reportedTotal ?? (hasPromptUsage ? promptUsage + outputOrEst : outputOrEst)
      const snippetRaw = reasoningText !== '' ? reasoningText : answerText
      const snippet = snippetRaw !== '' ? cleanText(snippetRaw, MAX_SNIPPET_CHARS) : undefined
      const stepNum = integerOf(data.step)
      activeStep = {
        seq,
        ...(stepNum === undefined ? {} : { step: stepNum }),
        interactionIndex: owner.index,
        tokens,
        reasoningTokens,
        answerTokens,
        toolCalls: 0,
        errors: 0,
        reads: 0,
        writes: 0,
        verifies: 0,
        repeatedError: false,
        tools: new Set(),
        paths: new Set(),
        ...(snippet === undefined ? {} : { snippet }),
      }
      continue
    }

    if (type === 'tool/call' && activeStep !== null) {
      const name = stringOf(data.name)
      if (name === undefined) continue
      const raw = typeof data.arguments === 'string' ? data.arguments : ''
      const args = parseCallArgs(data.arguments)
      const kind = callKindOf(name, args)
      const path = callPathOf(name, args)
      activeStep.toolCalls++
      if (kind === 'read') activeStep.reads++
      else if (kind === 'write') activeStep.writes++
      else if (kind === 'verify') activeStep.verifies++
      addBounded(activeStep.tools, name, MAX_STEP_TOOLS)
      if (path !== null) addBounded(activeStep.paths, path, MAX_STEP_PATHS)
      if (activeStep.snippet === undefined && raw !== '') {
        activeStep.snippet = cleanText(`${name}(${raw})`, MAX_SNIPPET_CHARS)
      }
      const callId = stringOf(data.callId)
      if (callId !== undefined) {
        if (pendingCalls.size >= MAX_PENDING_CALLS) pendingCalls.delete(pendingCalls.keys().next().value as string)
        pendingCalls.set(callId, { name, kind, path, step: activeStep })
      }
      continue
    }

    if (type === 'tool/result') {
      const message = asPlainObject(data.message)
      const callId = stringOf(asPlainObject(message?.source)?.callId) ?? stringOf(message?.toolCallId) ?? stringOf(data.callId)
      const call = callId === undefined ? undefined : pendingCalls.get(callId)
      if (callId !== undefined) pendingCalls.delete(callId)
      const targetStep = call?.step ?? activeStep
      if (targetStep === null) continue
      const texts = resultTextsOf(message?.content)
      const text = texts.join('\n')
      const failed = message?.isError === true || (call !== undefined && shellErrorOf(call.name, text))
      if (!failed) {
        lastErrorSig = ''
        continue
      }
      targetStep.errors++
      const sig = errorSignatureOf(call?.name ?? 'tool', text)
      if (sig === lastErrorSig) targetStep.repeatedError = true
      else lastErrorSig = sig
      if (targetStep.errorSnippet === undefined) {
        const excerpt = cleanText(text || 'Tool error', MAX_SNIPPET_CHARS)
        targetStep.errorSnippet = excerpt
      }
      continue
    }

    if (type === 'step/end') flushStep()
  }

  flushStep()

  const denominator = totalTokens > 0 ? totalTokens : Math.max(1, stepCount)
  const useTokens = totalTokens > 0
  for (const key of ['progress', 'rework', 'explore', 'waste'] as const) {
    const num = useTokens ? categories[key].tokens : categories[key].steps
    categories[key].share = stepCount === 0 ? 0 : num / denominator
  }
  const effectiveShare = stepCount === 0 ? 0 : categories.progress.share + categories.explore.share
  const reworkWasteShare = stepCount === 0 ? 0 : categories.rework.share + categories.waste.share

  const retained = interactions.slice(-MAX_INTERACTIONS)
  const outInteractions: SemanticInteraction[] = retained.map((item) => {
    const num = useTokens ? item.tokens : item.steps
    return {
      index: item.index,
      seq: item.seq,
      startSeq: item.startSeq,
      endSeq: item.endSeq,
      prompt: item.prompt,
      intent: finalizeInteractionIntent(item),
      category: dominantCategoryOf(item),
      tokens: item.tokens,
      reasoningTokens: item.reasoningTokens,
      answerTokens: item.answerTokens,
      steps: item.steps,
      toolCalls: item.toolCalls,
      errors: item.errors,
      tools: [...item.tools],
      paths: [...item.paths],
      share: stepCount === 0 ? 0 : num / denominator,
    }
  })

  const result: SemanticsAnalysis = {
    totalTokens,
    reasoningTokens: totalReasoning,
    answerTokens: totalAnswer,
    stepCount,
    interactionCount: interactions.length,
    effectiveShare,
    reworkWasteShare,
    digestBytes: 0,
    compactions,
    categories,
    interactions: outInteractions,
    steps,
  }
  result.digestBytes = Buffer.byteLength(buildSemanticDigest(result), 'utf8')
  return result
}
