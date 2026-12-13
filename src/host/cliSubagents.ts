import { basename, posix } from 'node:path'
import { commandArgsRecordOf, markersOfText } from '../shared/commands'
import { stringOf } from '../shared/decode'
import { isExternalSessionId, type ExternalSessionId } from '../shared/external'
import { kindOfCall, parseCallArgs, pathOfArgs } from '../shared/fileOps'

export type CliSubagentSource = 'paseo' | 'codex' | 'claude'

export interface CliSubagentCall {
  source: CliSubagentSource
  action: 'run' | 'send'
  value: string
  text: string
  title?: string
  model?: string
  async: boolean
}

export interface CliSubagentOutput {
  sessionId?: string
  model?: string
  tokens?: number
  exitCode?: number
}

export const SHELL_TOOLS = new Set(['bash', 'Bash', 'pwsh', 'exec_command', 'shell_command', 'shell'])
export const SHELL_WORDS = /(?:'[^']*(?:'|$)|"(?:\\.|[^"\\])*(?:"|$)|\\.|[^\s'"\\|;&<>])+/gu

const PASEO_VALUE_OPTIONS = new Set([
  '--title', '--provider', '--model', '--thinking', '--mode', '--new-workspace', '--worktree-mode', '--worktree-slug',
  '--new-branch', '--base', '--branch', '--pr-number', '--forge', '--workspace', '--image', '--cwd', '--env', '--label',
  '--wait-timeout', '--output-schema', '--host', '--home', '--format', '-o', '--prompt', '--prompt-file', '--behavior',
])
const CODEX_VALUE_OPTIONS = new Set([
  '-m', '--model', '-c', '--config', '-C', '--cd', '-s', '--sandbox', '-a', '--ask-for-approval', '-p', '--profile',
  '--add-dir', '-i', '--image', '-o', '--output-last-message', '--output-schema', '--color', '--local-provider',
])
const CLAUDE_VALUE_OPTIONS = new Set([
  '--model', '--fallback-model', '--output-format', '--input-format', '--max-turns', '--max-budget-usd',
  '--permission-mode', '--allowedTools', '--allowed-tools', '--disallowedTools', '--disallowed-tools',
  '--append-system-prompt', '--system-prompt', '--resume', '-r', '--session-id', '--add-dir', '--agent', '--effort',
  '--mcp-config', '--json-schema', '--settings',
])
const HELP_FLAGS = new Set(['-h', '--help', '-V', '--version'])
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const CODEX_SESSION_RE = /(?:^|\r?\n)session id:\s*([0-9a-f-]{36})\b/iu
const CODEX_SESSION_ALL_RE = /(?:(?:^|\r?\n)session id:\s*|"thread_id"\s*:\s*")([0-9a-f-]{36})\b/giu
const CODEX_THREAD_JSON_RE = /"thread_id"\s*:\s*"([0-9a-f-]{36})"/iu
const CODEX_MODEL_RE = /(?:^|\r?\n)model:\s*(\S+)/iu
const CODEX_TOKENS_RE = /(?:^|\r?\n)tokens used\r?\n([0-9][0-9,]*)\b/iu
const CLAUDE_SESSION_JSON_RE = /"session_id"\s*:\s*"([0-9a-f-]{36})"/iu
const HEADER_EXIT_RE = new RegExp(
  '^(?:(?:Created|Completed) At: [^\\r\\n]+\\r?\\n)*'
  + '(?:The tool\'s output was truncated[^]*?Here is a preview[^\\r\\n]*\\r?\\n)?'
  + 'Command exited with code (\\d+)\\.',
  'u',
)
const CHUNK_EXIT_RE = /^Chunk ID: [^]*?\r?\nProcess exited with code (\d+)(?:\r?$|\r?\n)/u
const TASK_START_RE = /Tool is running as a background task with task id:\s*(\S+)/u
const TASK_FINISH_RE = /Task id "([^"]+)" finished with result:\r?\n([^]*?)(?:\r?\nLog:\s+\S+\s*)?(?:\r?\n<\/SYSTEM_MESSAGE>\s*)?$/u
const HEREDOC_RE = /<<(-?)[ \t]*(?:'([^'\r\n]+)'|"([^"\r\n]+)"|\\?([^\s'"\\;&|<>()]+))/gu
const ENV_ASSIGN_RE = /^(?:(?:export|local|readonly)\s+)?[A-Za-z_]\w*=(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\;&|])*\s+/u
const WRAPPER_RE = /^(?:command|nohup)\s+/u
const ENV_CMD_RE = new RegExp(
  '^env(?:\\s+(?:-[i0]|--ignore-environment|--null|-u\\s+\\S+|-C\\s+\\S+|'
  + '[A-Za-z_]\\w*=(?:\'[^\']*\'|"(?:\\\\.|[^"\\\\])*"|\\\\.|[^\\s\'"\\\\;&|])*))*\\s+',
  'u',
)
const TIMEOUT_CMD_RE = new RegExp(
  '^timeout(?:\\s+(?:--preserve-status|--foreground|-v|--verbose|(?:-[sk]|--signal|--kill-after)(?:=|\\s+)\\S+))*\\s+\\S+\\s+',
  'u',
)

export function unquote(word: string): string {
  const unwrapped = /^(['"])([^]*)\1$/u.test(word)
    ? word.slice(1, -1)
    : word.startsWith('"') || word.startsWith("'") ? word.slice(1) : word
  return unwrapped.replace(/\\(["'\s\\])/gu, '$1')
}

const READ_SHELL_RE = /^(cat|head|tail|sed)\s+(.+)$/su

export function readPathsOf(name: string, args: Record<string, unknown> | null, shell: string): string[] {
  const path = name === 'view_file' ? stringOf(args?.AbsolutePath) ?? null
    : kindOfCall(name, args) === 'read' ? pathOfArgs(name, args) : null
  if (path !== null) return [posix.normalize(path.replaceAll('\\', '/'))]
  const command = READ_SHELL_RE.exec(shell)
  if (command === null || /[|;&<>$*`?]/u.test(command[2])) return []
  const words = [...command[2].matchAll(SHELL_WORDS)].map(match => unquote(match[0]))
  if (command[1] === 'sed') {
    if (words[0] !== '-n' || !/^\d+(?:,\d+)?p$/u.test(words[1] ?? '')) return []
    words.splice(0, 2)
  } else if (command[1] !== 'cat' && /^-[nc]$/u.test(words[0])) words.splice(0, 2)
  return words.filter(word => word !== '' && !word.startsWith('-')).map(word => posix.normalize(word))
}

export function normalizeShellCommand(command: string): string {
  return command.replace(/\\\r?\n/gu, ' ').trim().replace(/^cd\s+(?:'[^']*'|"[^"]*"|[^\s;&]+)\s*&&\s*/u, '')
}

function stripWrappers(command: string): string {
  let current = command.trimStart()
  for (let pass = 0; pass < 8; pass++) {
    const next = current
      .replace(WRAPPER_RE, '')
      .replace(ENV_CMD_RE, '')
      .replace(TIMEOUT_CMD_RE, '')
      .replace(ENV_ASSIGN_RE, '')
      .trimStart()
    if (next === current) break
    current = next
  }
  return current
}

function scanCommandSubEnd(input: string, openIndex: number): number {
  let depth = 1
  let quote: '"' | "'" | null = null
  let escaped = false
  let j = openIndex
  for (; j < input.length && depth > 0; j++) {
    const c = input[j]
    if (escaped) {
      escaped = false
      continue
    }
    if (quote === "'") {
      if (c === "'") quote = null
      continue
    }
    if (c === '\\') {
      escaped = true
      continue
    }
    if (quote === '"') {
      if (c === '"') quote = null
      continue
    }
    if (c === "'" || c === '"') quote = c
    else if (c === '(') depth++
    else if (c === ')') depth--
  }
  return depth === 0 ? j : -1
}

function heredocsOfLine(line: string): { delim: string; stripTabs: boolean }[] {
  const out: { delim: string; stripTabs: boolean }[] = []
  let quote: '"' | "'" | null = null
  let escaped = false
  let i = 0
  while (i < line.length) {
    const ch = line[i]
    if (escaped) {
      escaped = false
      i++
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = null
      i++
      continue
    }
    if (ch === '\\') {
      escaped = true
      i++
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = null
      i++
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      i++
      continue
    }
    if (ch === '<' && line[i - 1] !== '<' && line[i + 1] === '<' && line[i + 2] !== '<') {
      HEREDOC_RE.lastIndex = i
      const match = HEREDOC_RE.exec(line)
      if (match !== null && match.index === i) {
        const delim = match.at(2) ?? match.at(3) ?? match[4]
        out.push({ delim, stripTabs: match[1] === '-' })
        i = match.index + match[0].length
        continue
      }
    }
    i++
  }
  return out
}

function skipHeredocBodies(input: string, pos: number, docs: readonly { delim: string; stripTabs: boolean }[]): number {
  let cursor = pos
  for (const { delim, stripTabs } of docs) {
    while (cursor < input.length) {
      const nl = input.indexOf('\n', cursor)
      const end = nl < 0 ? input.length : nl
      const raw = input.slice(cursor, end).replace(/\r$/u, '')
      const line = stripTabs ? raw.replace(/^\t+/u, '') : raw
      cursor = nl < 0 ? input.length : nl + 1
      if (line === delim) break
    }
  }
  return cursor
}

function splitStatements(input: string, depth: number, out: { command: string; async: boolean; piped: boolean }[]): void {
  let start = 0
  let lineStart = 0
  let quote: '"' | "'" | null = null
  let escaped = false
  let paren = 0
  let backtick = false
  let piped = false

  const emit = (end: number, bg: boolean, hadPipe: boolean): void => {
    const segment = input.slice(start, end).trim()
    if (segment === '') return
    out.push({ command: segment, async: bg, piped: hadPipe })
    if (depth >= 3) return
    for (const nested of extractSubstitutions(segment)) splitStatements(nested, depth + 1, out)
  }

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (quote === '"') {
      if (ch === '$' && input[i + 1] === '(') {
        const end = scanCommandSubEnd(input, i + 2)
        if (end > 0) i = end - 1
        continue
      }
      if (ch === '"') quote = null
      continue
    }
    if (backtick) {
      if (ch === '`') backtick = false
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '`') {
      backtick = true
      continue
    }
    if (ch === '(') {
      paren++
      continue
    }
    if (ch === ')' && paren > 0) {
      paren--
      continue
    }
    if (paren > 0) continue
    if (ch === '#' && (i === start || /\s/u.test(input[i - 1]))) {
      emit(i, false, piped)
      const nl = input.indexOf('\n', i)
      if (nl < 0) return
      const docs = heredocsOfLine(input.slice(lineStart, i))
      start = docs.length > 0 ? skipHeredocBodies(input, nl + 1, docs) : nl + 1
      lineStart = start
      piped = false
      i = start - 1
      continue
    }
    if (ch === '\n' || ch === '\r' || ch === ';') {
      emit(i, false, piped)
      if (ch === '\n') {
        const docs = heredocsOfLine(input.slice(lineStart, i))
        start = docs.length > 0 ? skipHeredocBodies(input, i + 1, docs) : i + 1
        lineStart = start
        i = start - 1
      } else {
        start = i + 1
      }
      piped = false
      continue
    }
    if (ch === '&') {
      if (input[i + 1] === '&') {
        emit(i, false, piped)
        i++
        start = i + 1
        piped = false
      } else if (input[i - 1] !== '>' && input[i - 1] !== '<' && input[i + 1] !== '>') {
        emit(i, true, piped)
        start = i + 1
        piped = false
      }
      continue
    }
    if (ch === '|') {
      if (input[i + 1] === '|') {
        emit(i, false, piped)
        i++
        start = i + 1
        piped = false
      } else {
        emit(i, false, piped)
        start = i + 1
        piped = true
      }
    }
  }
  emit(input.length, false, piped)
}

function extractSubstitutions(segment: string): string[] {
  const found: string[] = []
  let quote: '"' | "'" | null = null
  let escaped = false
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (ch === '"') {
      quote = quote === '"' ? null : '"'
      continue
    }
    if (ch === "'" && quote === null) {
      quote = "'"
      continue
    }
    if (ch === '$' && segment[i + 1] === '(') {
      const start = i + 2
      const end = scanCommandSubEnd(segment, start)
      if (end > 0) {
        found.push(segment.slice(start, end - 1))
        i = end - 1
      } else if (start < segment.length) {
        found.push(segment.slice(start))
        break
      }
    } else if (ch === '`') {
      const start = i + 1
      let j = start
      let innerEsc = false
      for (; j < segment.length; j++) {
        const c = segment[j]
        if (innerEsc) {
          innerEsc = false
          continue
        }
        if (c === '\\') {
          innerEsc = true
          continue
        }
        if (c === '`') break
      }
      if (j < segment.length) {
        found.push(segment.slice(start, j))
        i = j
      }
    }
  }
  return found
}

interface ParsedArgs {
  positional: string[]
  options: Map<string, string>
  hasStdinRedir: boolean
}

function parseWords(tail: string, valueOptions: ReadonlySet<string>): ParsedArgs {
  const words = [...tail.matchAll(SHELL_WORDS)]
  const positional: string[] = []
  const options = new Map<string, string>()
  let flags = true
  let cursor = 0
  let hasStdinRedir = false
  for (let index = 0; index < words.length; index++) {
    const match = words[index]
    const gap = tail.slice(cursor, match.index)
    if (/[|;&>#\r\n]/u.test(gap) || match[0].startsWith('#')) break
    if (gap.includes('<')) {
      hasStdinRedir = true
      break
    }
    cursor = match.index + match[0].length
    const word = unquote(match[0])
    if (flags && word === '--') {
      flags = false
      continue
    }
    if (flags && match[0].startsWith('-') && match[0] !== '-') {
      const equals = word.indexOf('=')
      const key = equals < 0 ? word : word.slice(0, equals)
      options.set(key, equals < 0 ? '' : unquote(word.slice(equals + 1)))
      const next = words.at(index + 1)
      if (equals < 0 && next !== undefined && valueOptions.has(key)
        && /^\s+$/u.test(tail.slice(cursor, next.index))) {
        options.set(key, unquote(next[0]))
        cursor = next.index + next[0].length
        index++
      }
      continue
    }
    positional.push(word)
  }
  if (tail.slice(cursor).includes('<')) hasStdinRedir = true
  return { positional, options, hasStdinRedir }
}

function hasHelpFlag(options: ReadonlyMap<string, string>): boolean {
  for (const flag of HELP_FLAGS) if (options.has(flag)) return true
  return false
}

function cliCallOf(
  source: CliSubagentSource,
  action: 'run' | 'send',
  value: string,
  text: string,
  async: boolean,
  title?: string,
  model?: string,
): CliSubagentCall {
  return {
    source,
    action,
    value,
    text,
    async,
    ...(title !== undefined && title !== '' ? { title } : {}),
    ...(model !== undefined && model !== '' ? { model } : {}),
  }
}

function parsePaseo(tail: string, bg: boolean): CliSubagentCall | undefined {
  const { positional, options } = parseWords(tail, PASEO_VALUE_OPTIONS)
  if (hasHelpFlag(options)) return
  const sub = positional[0]
  if (sub !== 'run' && sub !== 'send') return
  const rest = positional.slice(1)
  if (sub === 'run') {
    const title = options.get('--title')
    const prompt = options.get('--prompt') ?? rest.at(0) ?? ''
    const promptFile = options.get('--prompt-file') ?? ''
    const text = prompt !== '' ? prompt : promptFile
    if (text === '') return
    return cliCallOf('paseo', 'run', text, text, bg || options.has('--no-wait'), title === undefined ? undefined : unquote(title), options.get('--model'))
  }
  const target = rest[0] ?? ''
  if (target === '') return
  const text = options.get('--prompt') ?? rest.at(1) ?? options.get('--prompt-file') ?? ''
  return cliCallOf('paseo', 'send', target, text, bg || options.has('--no-wait'))
}

function outputTitleOf(path: string | undefined): string | undefined {
  if (path === undefined || path === '') return undefined
  const base = basename(path.replaceAll('\\', '/')).replace(/\.(?:md|txt|log|json)$/iu, '').trim()
  return base === '' ? undefined : base
}

function parseCodex(tail: string, bg: boolean, piped: boolean): CliSubagentCall | undefined {
  const { positional, options, hasStdinRedir } = parseWords(tail, CODEX_VALUE_OPTIONS)
  if (hasHelpFlag(options)) return
  const sub = positional[0]
  if (sub !== 'exec' && sub !== 'resume' && sub !== 'review') return
  const model = options.get('-m') ?? options.get('--model')
  const title = outputTitleOf(options.get('-o') ?? options.get('--output-last-message'))
  if (sub === 'exec' && positional[1] === 'resume') {
    const target = positional[2] ?? ''
    const prompt = positional[3] ?? ''
    if (UUID_RE.test(target)) return cliCallOf('codex', 'send', target, prompt, bg, title, model)
    const text = target === '' || target === '-' ? prompt : target
    if (text === '' && title === undefined && !piped && !hasStdinRedir) return
    return cliCallOf('codex', 'run', text || title || 'codex exec resume', text, bg, title, model)
  }
  if (sub === 'resume') {
    const target = positional[1] ?? ''
    if (!UUID_RE.test(target)) return
    return cliCallOf('codex', 'send', target, positional[2] ?? '', bg, title, model)
  }
  if (sub === 'review') {
    const prompt = positional[1] ?? ''
    return cliCallOf('codex', 'run', prompt || 'codex review', prompt, bg, title ?? 'codex review', model)
  }
  const prompt = positional[1] ?? ''
  const stdinPrompt = prompt === '-' || piped || hasStdinRedir
  if (prompt === '' && title === undefined && !stdinPrompt) return
  const text = prompt === '-' ? '' : prompt
  return cliCallOf('codex', 'run', text || title || 'codex exec', text, bg, title, model)
}

function parseClaude(tail: string, bg: boolean, piped: boolean): CliSubagentCall | undefined {
  const { positional, options, hasStdinRedir } = parseWords(tail, CLAUDE_VALUE_OPTIONS)
  if (hasHelpFlag(options)) return
  if (positional[0] === 'mcp') return
  if (!options.has('-p') && !options.has('--print')) return
  const prompt = (options.get('-p') || options.get('--print') || positional.at(0)) ?? ''
  const resume = options.get('--resume') ?? options.get('-r')
  const model = options.get('--model')
  if (resume !== undefined && resume !== '') return cliCallOf('claude', 'send', resume, prompt, bg, undefined, model)
  if (prompt === '' && !piped && !hasStdinRedir) return
  return cliCallOf('claude', 'run', prompt || 'claude -p', prompt, bg, undefined, model)
}

function parseStatement(command: string, bg: boolean, piped: boolean): CliSubagentCall | undefined {
  const stripped = stripWrappers(command)
  const head = /^(?:[\w./-]+\/)?(paseo|codex|claude)(?:\s+|$)/u.exec(stripped)
  if (head === null) return
  const bin = head[1]
  const tail = stripped.slice(head[0].length)
  if (bin === 'paseo') return parsePaseo(tail, bg)
  if (bin === 'codex') return parseCodex(tail, bg, piped)
  return parseClaude(tail, bg, piped)
}

export function cliSubagentCallsOf(shell: string): CliSubagentCall[] {
  if (!shell.includes('paseo') && !shell.includes('codex') && !shell.includes('claude')) return []
  const statements: { command: string; async: boolean; piped: boolean }[] = []
  splitStatements(shell, 0, statements)
  const calls: CliSubagentCall[] = []
  for (const { command, async, piped } of statements) {
    const parsed = parseStatement(command, async, piped)
    if (parsed !== undefined) calls.push(parsed)
  }
  return calls
}

export function directHarnessCliCallsOf(shell: string): CliSubagentCall[] {
  if (!shell.includes('codex') && !shell.includes('claude')) return []
  return cliSubagentCallsOf(shell).filter(call => call.source !== 'paseo')
}

function wrapperExitCodeOf(text: string): number | undefined {
  const marked = markersOfText(text).exit
  if (marked !== undefined) return marked
  const raw = HEADER_EXIT_RE.exec(text)?.[1] ?? CHUNK_EXIT_RE.exec(text)?.[1]
  if (raw === undefined) return undefined
  const code = Number(raw)
  return Number.isSafeInteger(code) ? code : undefined
}

export function codexSessionIdsOf(text: string): string[] {
  const ids: string[] = []
  for (const match of text.matchAll(CODEX_SESSION_ALL_RE)) ids.push(match[1])
  return ids
}

export function codexOutputOf(text: string): CliSubagentOutput {
  const sessionId = CODEX_SESSION_RE.exec(text)?.[1] ?? CODEX_THREAD_JSON_RE.exec(text)?.[1]
  const model = CODEX_MODEL_RE.exec(text)?.[1]
  const rawTokens = CODEX_TOKENS_RE.exec(text)?.[1]
  const tokens = rawTokens === undefined ? undefined : Number(rawTokens.replaceAll(',', ''))
  const exitCode = wrapperExitCodeOf(text)
  return {
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(model === undefined ? {} : { model }),
    ...(tokens !== undefined && Number.isSafeInteger(tokens) && tokens >= 0 ? { tokens } : {}),
    ...(exitCode === undefined ? {} : { exitCode }),
  }
}

export function claudeCliOutputOf(text: string): CliSubagentOutput {
  const sessionId = CLAUDE_SESSION_JSON_RE.exec(text)?.[1]
  const exitCode = wrapperExitCodeOf(text)
  return {
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(exitCode === undefined ? {} : { exitCode }),
  }
}

export function cliSubagentOutputOf(source: 'codex' | 'claude', text: string): CliSubagentOutput {
  return source === 'codex' ? codexOutputOf(text) : claudeCliOutputOf(text)
}

export function cliSubagentSessionIdOf(source: 'codex' | 'claude', sessionId: string | undefined): ExternalSessionId | undefined {
  if (sessionId === undefined) return undefined
  const id: ExternalSessionId = `ext:${source}:${sessionId}`
  return isExternalSessionId(id) ? id : undefined
}

export function antigravityTaskStartOf(text: string): string | undefined {
  return TASK_START_RE.exec(text)?.[1]
}

export function antigravityTaskFinishOf(text: string): { taskId: string; body: string } | undefined {
  const match = TASK_FINISH_RE.exec(text)
  return match === null ? undefined : { taskId: match[1], body: match[2] }
}

export function cliSubagentLabelOf(call: CliSubagentCall, description?: string): string {
  const desc = description?.trim()
  if (desc !== undefined && desc !== '') return desc.slice(0, 160)
  if (call.title !== undefined && call.title !== '') return call.title.slice(0, 160)
  const firstLine = call.text.trim().split(/\r?\n/u, 1)[0].trim()
  if (firstLine !== '') return firstLine.slice(0, 80)
  return `${call.source} ${call.action}`
}

export interface PendingCliSubagent {
  source: 'codex' | 'claude'
  resumeId?: string
  model?: string
  dispatchedAt: number
  label: string
}

export interface CliSubagentCatalog {
  version: 3
  childId: ExternalSessionId
  childCreatedAt: number
  dispatchedAt: number
  mode: 'external'
  origin: 'cli'
  name: string
  label: string
  provider: 'codex' | 'claude'
  model?: string
}

export function cliSubagentTasksOf(
  name: string,
  rawArgs: unknown,
  dispatchedAt: number,
): PendingCliSubagent[] {
  if (!SHELL_TOOLS.has(name)) return []
  const args = commandArgsRecordOf(rawArgs)
  const command = stringOf(args?.command) ?? stringOf(args?.cmd)
  if (command === undefined) return []
  const description = stringOf(args?.description)
  const calls = directHarnessCliCallsOf(normalizeShellCommand(command))
  return calls.map(call => ({
    source: call.source as 'codex' | 'claude',
    ...(call.action === 'send' ? { resumeId: call.value } : {}),
    ...(call.model === undefined ? {} : { model: call.model }),
    dispatchedAt,
    label: cliSubagentLabelOf(call, calls.length === 1 ? description : undefined),
  }))
}

export function cliSubagentTaskOf(
  name: string,
  rawArgs: unknown,
  dispatchedAt: number,
): PendingCliSubagent | undefined {
  return cliSubagentTasksOf(name, rawArgs, dispatchedAt).at(0)
}

export function paseoText(raw: string): string {
  return raw.trim().replace(/^Chunk ID:[^]*?\n(?:Final output|Output):\s*/u, '')
    .replace(/^(?:(?:Created|Completed) At: [^\r\n]+\r?\n)+/u, '')
    .replace(/^Command exited with code \d+\.\s+Command output:\s*/u, '')
    .replace(/\[exit code: \d+\]\s*$/u, '').trim()
}

export function paseoResult(raw: string): Record<string, unknown> | null {
  const text = paseoText(raw)
  const row = /^(\S+)[ \t]{2,}(created|running|completed|permission|timeout|error)(?=[ \t]|$)/mu.exec(text)
  return parseCallArgs(text) ?? (row === null ? null : { agentId: row[1], status: row[2] })
}

export function paseoResponsesOf(raw: string): { text: string; id: string; title: string }[] {
  return [...paseoText(raw).matchAll(/^\{(?:[^\r\n]*\}|\r?\n[^]*?^\})[ \t]*\r?$/gmu)].flatMap(([text]) => {
    const data = paseoResult(text)
    const id = stringOf(data?.agentId)
    return id === undefined ? [] : [{ text, id: unquote(id), title: unquote(stringOf(data?.title) ?? '') }]
  })
}

export function cliSubagentCatalogOf(
  task: PendingCliSubagent,
  text: string,
  overrideId?: string | null,
): CliSubagentCatalog | undefined {
  const output = cliSubagentOutputOf(task.source, text)
  const nativeId = overrideId === null ? task.resumeId : (overrideId ?? output.sessionId ?? task.resumeId)
  const childId = cliSubagentSessionIdOf(task.source, nativeId)
  if (childId === undefined) return undefined
  const model = output.model ?? task.model
  return {
    version: 3,
    childId,
    childCreatedAt: task.dispatchedAt,
    dispatchedAt: task.dispatchedAt,
    mode: 'external',
    origin: 'cli',
    name: task.label,
    label: task.label,
    provider: task.source,
    ...(model === undefined ? {} : { model }),
  }
}

export function cliSubagentCatalogsOf(tasks: readonly PendingCliSubagent[], text: string): CliSubagentCatalog[] {
  if (tasks.length === 1) {
    const single = cliSubagentCatalogOf(tasks[0], text)
    return single === undefined ? [] : [single]
  }
  const codexIds = tasks.some(task => task.source === 'codex') ? codexSessionIdsOf(text) : []
  let codexCursor = 0
  const out: CliSubagentCatalog[] = []
  for (const task of tasks) {
    const override = task.source === 'codex' ? (codexIds.at(codexCursor++) ?? null) : undefined
    const found = cliSubagentCatalogOf(task, text, override)
    if (found !== undefined) out.push(found)
  }
  return out
}
