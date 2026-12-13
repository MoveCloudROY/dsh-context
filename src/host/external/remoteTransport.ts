import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { isIP } from 'node:net'
import { posix } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import { gunzipSync, gzipSync } from 'node:zlib'
import { asPlainObject, stringOf } from '../../shared/decode'
import { createPaseoSocketSession, type PaseoSocketFactory, type PaseoSocketSession } from './paseoRelaySocket'
import type {
  CommandResult,
  CommandRunner,
  RemoteBatchItem,
  RemoteChunkResult,
  RemoteDaemonInfo,
  RemoteFileEntry,
  RemotePaseoSpec,
  RemoteRootGroup,
  RemoteTransport,
} from './remoteTypes'

export const ALLOWED_MAX_FILE_BYTES = 64 * 1024 * 1024
const MAX_CHUNK_BYTES = 4 * 1024 * 1024
const SSH_LIST_BYTES = 1024 * 1024
const SOCKET_CHUNK_BYTES = 1024 * 1024
const SOCKET_LIST_BYTES = 1024 * 1024
const SOCKET_BATCH_BYTES = 1024 * 1024
const SOCKET_EXCHANGE_TIMEOUT = 45_000
const RELAY_BYTES = 512 * 1024
const RELAY_WIRE_BYTES = 56 * 1024
const RELAY_LIST_BYTES = 256 * 1024
const RELAY_BATCH_BYTES = 96 * 1024
const MAX_BATCH_FILES = 64
const MAX_LIST_PAGES = 1024
const MAX_LIST_FILES = 65_536
const MAX_COMMAND_BYTES = 16 * 1024 * 1024
const TERMINAL_TIMEOUT = 30_000
const CAPTURE_TIMEOUT = 25_000
const FRAME_ATTEMPTS = 3
const RELAY_LINE_CHARS = 250
const RELAY_SEND_BYTES = 768
const unsafeArgument = /[\s\p{Cc}]/u
const uuid = '[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}'
const credentialNames = ['config.json', 'daemon-keypair.json', 'push-tokens.json', 'local-credential.json']
const roots = [
  ['antigravity/brain', '.gemini/antigravity-cli/brain', 4],
  ['claude/projects', '.claude/projects', 4],
  ['codex/archived_sessions', '.codex/archived_sessions', 1],
  ['codex/sessions', '.codex/sessions', 4],
  ['paseo/agents', '.paseo/agents', 2],
  ['paseo/projects', '.paseo/projects', 1],
] as const
const paths = [
  /^paseo\/projects\/(?:projects|workspaces)\.json$/u,
  /^paseo\/agents\/[a-zA-Z0-9._-]+\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.json$/u,
  new RegExp(`^claude/projects/[a-zA-Z0-9._-]+/${uuid}\\.jsonl$`, 'u'),
  new RegExp(`^claude/projects/[a-zA-Z0-9._-]+/${uuid}/subagents/agent-[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}\\.jsonl$`, 'u'),
  /^codex\/sessions\/\d{4}\/(?:0[1-9]|1[0-2])\/(?:0[1-9]|[12]\d|3[01])\/rollout-[a-zA-Z0-9._-]+\.jsonl$/u,
  /^codex\/archived_sessions\/(?![aA][uU][tT][hH])[a-zA-Z0-9._-]+\.jsonl$/u,
  /^antigravity\/brain\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/\.system_generated\/logs\/transcript(?:_full)?\.jsonl$/u,
]

export function isRemoteEndpointArgument(value: string): boolean {
  return value !== '' && !value.startsWith('-') && !unsafeArgument.test(value)
}

export function isAllowedRemoteRelPath(relPath: string): boolean {
  if (unsafeArgument.test(relPath) || relPath.includes('..') || relPath.split('/').includes('.')) return false
  if (!paths.some(pattern => pattern.test(relPath))) return false
  if (!relPath.startsWith('paseo/agents/')) return true
  const name = posix.basename(relPath).toLowerCase()
  return !name.endsWith('.tmp.json') && !credentialNames.includes(name)
}

export function parseSshTarget(raw: string): { target: string; port?: number } | null {
  if (!isRemoteEndpointArgument(raw)) return null
  const hasScheme = /^ssh:\/\//iu.test(raw)
  const match = /^(?:([a-zA-Z0-9_][a-zA-Z0-9_.-]*)@)?(\[[0-9a-fA-F:.]+\]|[a-zA-Z0-9][a-zA-Z0-9._-]*)(?::(\d+))?$/u
    .exec(hasScheme ? raw.slice(6) : raw)
  if (match === null) return null
  const [, user = '', host, portText = ''] = match
  if (!hasScheme && portText !== '') return null
  const address = host.startsWith('[') ? host.slice(1, -1) : host
  if (address !== host && isIP(address) !== 6) return null
  const target = user === '' ? address : `${user}@${address}`
  if (portText === '') return { target }
  const port = Number(portText)
  return port >= 1 && port <= 65_535 ? { target, port } : null
}

export const runCommand: CommandRunner = (command, args, options) => new Promise((resolve, reject) => {
  execFile(command, args, {
    encoding: 'buffer',
    maxBuffer: MAX_COMMAND_BYTES,
    timeout: options?.timeoutMs ?? TERMINAL_TIMEOUT,
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
    killSignal: 'SIGKILL',
    windowsHide: true,
  }, (error, stdout, stderr) => {
    const code = error === null ? 0 : error.code
    if (typeof code !== 'number') {
      reject(new Error('Remote command failed to complete'))
      return
    }
    resolve({ stdout, stderr: stderr.toString(), code })
  })
})

async function invoke(
  runner: CommandRunner, command: string, args: readonly string[], timeoutMs: number, signal?: AbortSignal,
): Promise<CommandResult | null> {
  try {
    signal?.throwIfAborted()
    const result = await runner(command, args, { timeoutMs, ...(signal === undefined ? {} : { signal }) })
    signal?.throwIfAborted()
    return result
  } catch {
    return null
  }
}

function stdoutOf(result: CommandResult | null): Buffer | null {
  return result?.code === 0 ? result.stdout : null
}

export function parseCliJson(data: Buffer | null): unknown {
  if (data === null) return null
  const text = data.toString().trim()
  if (text === '') return null
  try {
    return JSON.parse(text)
  } catch {
    for (let index = text.indexOf('\n'); index >= 0; index = text.indexOf('\n', index + 1)) {
      const candidate = text.slice(index + 1).trimStart()
      if (!candidate.startsWith('{') && !candidate.startsWith('[')) continue
      try {
        return JSON.parse(candidate)
      } catch {}
    }
    return null
  }
}

function daemonInfo(data: Buffer | null): RemoteDaemonInfo | null {
  const parsed = asPlainObject(parseCliJson(data))
  if (parsed === null) return null
  const error = asPlainObject(parsed.error)
  const details = asPlainObject(error?.details)
  const row = error !== null ? details : parsed
  if (row === null || (error !== null && row.connectedDaemon !== 'reachable')) return null
  if (row.connectedDaemon !== undefined && row.connectedDaemon !== 'reachable') return null
  const serverId = stringOf(row.serverId)
  const hostname = stringOf(row.hostname)
  const homeDir = stringOf(row.homeDir) ?? stringOf(row.home)
  const version = stringOf(row.daemonVersion) ?? stringOf(row.version)
  return {
    ...(serverId === undefined ? {} : { serverId }),
    ...(hostname === undefined ? {} : { hostname }),
    ...(homeDir === undefined ? {} : { homeDir }),
    ...(version === undefined ? {} : { version }),
  }
}

const remotePolicy = JSON.stringify([roots, paths.map(pattern => pattern.source).join('|'), credentialNames, ALLOWED_MAX_FILE_BYTES])
const remoteScript = String.raw`
import base64, errno, gzip, hashlib, json, os, re, socket, stat, struct, sys

roots, regex, secrets, max_file = json.loads(${JSON.stringify(remotePolicy)})
pattern = re.compile(regex, re.ASCII)
home = os.path.realpath(os.environ["HOME"])
home_fd = os.open(home, os.O_RDONLY | os.O_DIRECTORY)
dir_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
file_flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
skippable_errnos = (errno.ENOENT, errno.ENOTDIR, errno.ELOOP, errno.EACCES, errno.EPERM)

def allowed(path):
    if ".." in path or "." in path.split("/") or not pattern.fullmatch(path):
        return False
    if path.startswith("paseo/agents/"):
        name = path.rsplit("/", 1)[1].lower()
        return not name.endswith(".tmp.json") and name not in secrets
    return True

def open_dir(path):
    fd = os.dup(home_fd)
    try:
        for part in path.split("/"):
            child = os.open(part, dir_flags, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise

def open_file(path, cap):
    parent, name = path.rsplit("/", 1)
    directory = open_dir(parent)
    try:
        fd = os.open(name, file_flags, dir_fd=directory)
    finally:
        os.close(directory)
    file = os.fdopen(fd, "rb")
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > cap:
        file.close()
        raise ValueError("File is outside the read limits")
    return file, info

def codex_id(path):
    file, info = open_file(path, max_file)
    remaining = min(info.st_size, 256 * 1024)
    with file:
        while remaining > 0:
            line = file.readline(remaining)
            if not line:
                break
            remaining -= len(line)
            try:
                row = json.loads(line)
            except (ValueError, RecursionError):
                continue
            if isinstance(row, dict) and row.get("type") == "session_meta":
                payload = row.get("payload")
                if isinstance(payload, dict):
                    identifier = payload.get("id")
                    if not isinstance(identifier, str) or not identifier:
                        identifier = payload.get("session_id")
                    if isinstance(identifier, str) and ".." not in identifier and re.fullmatch("[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,255}", identifier):
                        return identifier
    return None

def entries(fd, logical, physical, depth, cursor, identify):
    children = []
    try:
        with os.scandir(fd) as scan:
            for entry in scan:
                try:
                    suffix = "/" if entry.is_dir(follow_symlinks=False) else ""
                    children.append((entry.name + suffix, entry))
                except OSError as error:
                    if error.errno not in skippable_errnos:
                        raise
    except OSError as error:
        if error.errno not in skippable_errnos:
            raise
    for name, entry in sorted(children):
        rel = logical + "/" + name
        try:
            if name.endswith("/"):
                if depth > 1 and (not cursor or rel > cursor or cursor.startswith(rel)):
                    child = os.open(entry.name, dir_flags, dir_fd=fd)
                    try:
                        yield from entries(child, rel[:-1], physical + "/" + entry.name, depth - 1, cursor, identify)
                    finally:
                        os.close(child)
            elif rel > cursor and allowed(rel):
                info = entry.stat(follow_symlinks=False)
                if stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= max_file:
                    path = physical + "/" + entry.name
                    try:
                        identifier = codex_id(path) if identify and rel.startswith("codex/") else None
                    except ValueError:
                        continue
                    yield [rel, os.path.join(home, path), info.st_size, info.st_mtime_ns / 1000000, info.st_ino, identifier]
        except OSError as error:
            if error.errno not in skippable_errnos:
                raise

def listing(cursor, limit, identify, prefixes=None):
    rows = []
    size = 32
    wanted = set(prefixes) if prefixes else None
    for logical, physical, depth in roots:
        if wanted is not None and logical.split("/", 1)[0] not in wanted:
            continue
        if cursor.startswith(logical + "/") or logical > cursor:
            try:
                directory = open_dir(physical)
            except OSError as error:
                if error.errno not in skippable_errnos:
                    raise
                continue
            try:
                for entry in entries(directory, logical, physical, depth, cursor, identify):
                    row = json.dumps(entry, separators=(",", ":")).encode()
                    size += len(row) + 1
                    if size > limit:
                        if not rows:
                            raise ValueError("File entry exceeds listing page capacity")
                        return b'{"more":true,"files":[' + b",".join(rows) + b"]}"
                    rows.append(row)
            finally:
                os.close(directory)
    return b'{"more":false,"files":[' + b",".join(rows) + b"]}"

def chunk(rel, absolute, offset, count, wire_limit=None, level=None):
    if not allowed(rel):
        raise ValueError("File is outside the allowed paths")
    for logical, physical, _ in roots:
        if rel.startswith(logical + "/"):
            path = physical + rel[len(logical):]
            break
    if os.path.join(home, path) != absolute:
        raise ValueError("File path does not match the remote home")
    file, info = open_file(path, max_file)
    with file:
        file.seek(offset)
        length = min(count, max(0, info.st_size - offset))
        data = file.read(length)
        if len(data) != length:
            raise ValueError("File was truncated during the read")
    compress_level = level if level else (6 if wire_limit else 1)
    compressed = gzip.compress(data, compresslevel=compress_level)
    while wire_limit and len(compressed) > wire_limit and length > 1:
        next_len = max(1, (length * wire_limit) // (len(compressed) + 1))
        length = next_len if next_len < length else length // 2
        data = data[:length]
        compressed = gzip.compress(data, compresslevel=compress_level)
    return struct.pack(">Q", info.st_size) + compressed

def probe():
    info = {"homeDir": home, "hostname": socket.gethostname()}
    try:
        file, _ = open_file(".paseo/server-id", 1024)
        with file:
            server_id = file.read(1025).decode().strip()
            if server_id and len(server_id) <= 1024:
                info["serverId"] = server_id
    except (OSError, ValueError):
        pass
    return json.dumps(info).encode()

def read_batch(items, limit, level=1):
    out = []
    total = 0
    for rel, absolute in items:
        if not allowed(rel):
            continue
        for logical, physical, _ in roots:
            if rel.startswith(logical + "/"):
                path = physical + rel[len(logical):]
                break
        if os.path.join(home, path) != absolute:
            continue
        try:
            file, info = open_file(path, limit)
            with file:
                data = file.read(info.st_size)
        except (OSError, ValueError):
            continue
        if len(data) != info.st_size:
            continue
        if out and total + len(data) > limit:
            break
        out.append([rel, info.st_size, base64.b64encode(data).decode()])
        total += len(data)
        if total >= limit:
            break
    return gzip.compress(json.dumps(out, separators=(",", ":")).encode(), compresslevel=level)

def dispatch(mode, args, nonce):
    action = {
        "list": lambda: gzip.compress(listing(*args), compresslevel=6),
        "chunk": lambda: chunk(*args),
        "batch": lambda: read_batch(*args),
        "probe": probe,
    }[mode]
    data = action()
    if nonce:
        payload = base64.b64encode(data).decode()
        digest = hashlib.sha256(payload.encode()).hexdigest()
        print("\x1b[3J\x1b[2J\x1b[H\nDSHCTX_BEGIN:" + nonce + ":" + digest)
        print(payload)
        print("DSHCTX_END:" + nonce, flush=True)
    else:
        sys.stdout.buffer.write(data)

try:
    if len(sys.argv) > 1:
        dispatch(*json.loads(sys.argv[1]))
    else:
        try:
            import termios
            attrs = termios.tcgetattr(0)
            attrs[3] &= ~termios.ECHO
            termios.tcsetattr(0, termios.TCSANOW, attrs)
        except Exception:
            pass
        print("DSHCTX_" + "READY:" + base64.b64encode(probe()).decode() + ":END", flush=True)
        parts = []
        for line in sys.stdin:
            text = line.strip()
            if not text:
                continue
            if text != ".":
                parts.append(text)
                continue
            raw = "".join(parts)
            parts.clear()
            if not raw:
                continue
            nonce = ""
            try:
                mode, args, nonce = json.loads(gzip.decompress(base64.b64decode(raw)))
                dispatch(mode, args, nonce)
            except Exception:
                if nonce:
                    print("\x1b[3J\x1b[2J\x1b[H\nDSHCTX_ERR:" + nonce, flush=True)
finally:
    os.close(home_fd)
`

type RemoteMode = 'probe' | 'list' | 'chunk' | 'batch'
type RemoteArgs = ReadonlyArray<string | number | boolean | readonly string[] | ReadonlyArray<readonly [string, string]>>
type RemoteRead = (mode: RemoteMode, args: RemoteArgs, signal?: AbortSignal) => Promise<Buffer | null>
const encodedScript = gzipSync(remoteScript).toString('base64')
const remoteProgram = `import base64,gzip;exec(gzip.decompress(base64.b64decode('${encodedScript}')))`

function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

function sshCommand(mode: RemoteMode, args: RemoteArgs): string {
  const inputs = JSON.stringify([mode, args, ''])
  return `python3 -c ${shellQuote(remoteProgram)} ${shellQuote(inputs)}`
}

function relayLines(base64: string, terminator: string): string[] {
  const lines: string[] = []
  for (let offset = 0; offset < base64.length; offset += RELAY_LINE_CHARS) {
    lines.push(base64.slice(offset, offset + RELAY_LINE_CHARS))
  }
  lines.push(terminator)
  return lines
}

function relayBatches(lines: readonly string[]): string[] {
  const batches: string[] = []
  let current = ''
  for (const line of lines) {
    const next = current === '' ? line : `${current}\n${line}`
    if (current !== '' && Buffer.byteLength(next) + 1 > RELAY_SEND_BYTES) {
      batches.push(`${current}\n`)
      current = line
    } else {
      current = next
    }
  }
  batches.push(`${current}\n`)
  return batches
}

function relayLauncher(boot: string): string {
  return `stty -echo 2>/dev/null; exec python3 -u -c 'import base64,gzip,sys;print("DSHCTX_"+"BOOT:${boot}",flush=True);exec(gzip.decompress(base64.b64decode("".join(iter(sys.stdin.readline,"END\\n")))))'\n`
}

function inflate(data: Buffer, limit: number): Buffer | null {
  try {
    return gunzipSync(data, { maxOutputLength: limit })
  } catch {
    return null
  }
}

function posixAbsolute(path: string): boolean {
  return path.startsWith('/') && posix.normalize(path) === path && !/[\p{Cc}\\]/u.test(path)
}

function matchesAbsolutePath(relPath: string, absPath: string): boolean {
  if (!posixAbsolute(absPath)) return false
  return roots.some(([logical, physical]) =>
    relPath.startsWith(`${logical}/`) && absPath.endsWith(`/${physical}${relPath.slice(logical.length)}`))
}

function fileEntry(value: unknown): { entry: RemoteFileEntry; sessionId: string | null } | null {
  if (!Array.isArray(value)) return null
  const [relPath, absPath, size, mtimeMs, ino, sessionId] = value as unknown[]
  if (typeof relPath !== 'string' || !isAllowedRemoteRelPath(relPath)) return null
  if (typeof absPath !== 'string' || !matchesAbsolutePath(relPath, absPath)) return null
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 || size > ALLOWED_MAX_FILE_BYTES) return null
  if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)) return null
  if (typeof ino !== 'number' || !Number.isInteger(ino) || ino < 0) return null
  return { entry: { relPath, absPath, size, mtimeMs, ino }, sessionId: stringOf(sessionId) ?? null }
}

function sessionMatches(path: string, sessionId: string | null, ids: ReadonlySet<string>): boolean {
  const parts = path.split('/')
  const filename = posix.basename(path, posix.extname(path))
  switch (parts[0]) {
    case 'antigravity': return ids.has(parts[2])
    case 'claude': return ids.has(filename) || (parts[4] === 'subagents' && ids.has(parts[3]))
    case 'codex': return sessionId !== null && ids.has(sessionId)
    default: return parts[1] === 'projects' || ids.has(filename)
  }
}

async function listFiles(
  read: RemoteRead,
  limit: number,
  ids: ReadonlySet<string> | undefined,
  prefixes: readonly RemoteRootGroup[] | undefined,
  signal: AbortSignal | undefined,
): Promise<RemoteFileEntry[] | null> {
  const files: RemoteFileEntry[] = []
  let cursor = ''
  let total = 0
  for (let pageNumber = 0; pageNumber < MAX_LIST_PAGES && !signal?.aborted; pageNumber++) {
    const header = ids !== undefined && ids.size > 0
    const args: RemoteArgs = prefixes === undefined || prefixes.length === 0
      ? [cursor, limit, header]
      : [cursor, limit, header, prefixes]
    const frame = await read('list', args, signal)
    if (frame === null) return null
    const page = asPlainObject(parseCliJson(inflate(frame, limit)))
    if (!Array.isArray(page?.files) || typeof page.more !== 'boolean') return null
    total += page.files.length
    if (total > MAX_LIST_FILES) return null
    const previous = cursor
    for (const row of page.files as unknown[]) {
      const decoded = fileEntry(row)
      if (decoded === null || decoded.entry.relPath <= cursor) return null
      const { entry, sessionId } = decoded
      cursor = entry.relPath
      if (ids === undefined || sessionMatches(cursor, sessionId, ids)) files.push(entry)
    }
    if (!page.more) return files
    if (cursor === previous) return null
  }
  return null
}

async function readChunk(
  read: RemoteRead, limit: number, entry: Pick<RemoteFileEntry, 'relPath' | 'absPath'>,
  offset: number, maxBytes: number, signal: AbortSignal | undefined, wireLimit?: number, compressLevel?: number,
): Promise<RemoteChunkResult | null> {
  const { relPath, absPath } = entry
  if (!isAllowedRemoteRelPath(relPath) || !matchesAbsolutePath(relPath, absPath)) return null
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(maxBytes)) return null
  if (maxBytes < 1 || maxBytes > MAX_CHUNK_BYTES) return null
  const count = Math.min(maxBytes, limit)
  const args: RemoteArgs = wireLimit !== undefined
    ? [relPath, absPath, offset, count, wireLimit]
    : compressLevel !== undefined
      ? [relPath, absPath, offset, count, 0, compressLevel]
      : [relPath, absPath, offset, count]
  const frame = await read('chunk', args, signal)
  if (frame === null || frame.length < 8) return null
  const size = Number(frame.readBigUInt64BE())
  if (size > ALLOWED_MAX_FILE_BYTES) return null
  const data = inflate(frame.subarray(8), count)
  const expected = Math.min(count, Math.max(0, size - offset))
  if (data === null) return null
  if (wireLimit === undefined ? data.length !== expected : data.length > expected || (expected > 0 && data.length === 0)) return null
  return { data, size, eof: offset + data.length >= size }
}

async function readBatch(
  read: RemoteRead,
  limit: number,
  entries: readonly Pick<RemoteFileEntry, 'relPath' | 'absPath'>[],
  signal: AbortSignal | undefined,
  compressLevel?: number,
): Promise<RemoteBatchItem[] | null> {
  const valid = entries
    .slice(0, MAX_BATCH_FILES)
    .filter(({ relPath, absPath }) => isAllowedRemoteRelPath(relPath) && matchesAbsolutePath(relPath, absPath))
  if (valid.length === 0) return []
  const allowed = new Set(valid.map(entry => entry.relPath))
  const pairs: ReadonlyArray<readonly [string, string]> = valid.map(({ relPath, absPath }) => [relPath, absPath])
  const args: RemoteArgs = compressLevel === undefined ? [pairs, limit] : [pairs, limit, compressLevel]
  const frame = await read('batch', args, signal)
  if (frame === null) return null
  const rows = parseCliJson(inflate(frame, limit * 2 + 65_536))
  if (!Array.isArray(rows) || rows.length > valid.length) return null
  const items: RemoteBatchItem[] = []
  for (const row of rows as unknown[]) {
    if (!Array.isArray(row)) return null
    const [relPath, size, encoded] = row as unknown[]
    if (typeof relPath !== 'string' || !allowed.has(relPath) || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 || size > limit) {
      return null
    }
    if (typeof encoded !== 'string') return null
    const data = Buffer.from(encoded, 'base64')
    if (data.length !== size) return null
    allowed.delete(relPath)
    items.push({ relPath, size, data })
  }
  return items
}

export function createSshTransport(sshTarget: string, runner: CommandRunner = runCommand): RemoteTransport {
  const target = parseSshTarget(sshTarget)
  const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'StrictHostKeyChecking=accept-new']
  if (target?.port !== undefined) args.push('-p', String(target.port))
  const read: RemoteRead = async (mode, input, signal) => target === null
    ? null
    : stdoutOf(await invoke(runner, 'ssh', [...args, '--', target.target, sshCommand(mode, input)], 15_000, signal))
  return {
    kind: 'ssh',
    async probe(signal) { return daemonInfo(await read('probe', [], signal)) },
    listFiles: (filter, signal) => listFiles(read, SSH_LIST_BYTES, filter?.sessionIds, filter?.prefixes, signal),
    readChunk: (entry, offset, maxBytes, signal) => readChunk(read, MAX_CHUNK_BYTES, entry, offset, maxBytes, signal),
    readBatch: (entries, signal) => readBatch(read, SSH_LIST_BYTES, entries, signal),
  }
}

function relayText(data: Buffer): string {
  return stripVTControlCharacters(data.toString()).replace(/\s+/gu, '')
}

function relayFrame(data: Buffer, nonce: string): Buffer | 'mismatch' | 'error' | null {
  const text = relayText(data)
  if (text.includes(`DSHCTX_ERR:${nonce}`)) return 'error'
  const begin = `DSHCTX_BEGIN:${nonce}:`
  const marker = text.indexOf(begin)
  if (marker < 0) return null
  const start = marker + begin.length
  const end = text.indexOf(`DSHCTX_END:${nonce}`, start)
  if (end < 0) return null
  const hash = text.slice(start, start + 64)
  const payload = text.slice(start + 64, end)
  if (!/^[a-f0-9]{64}$/u.test(hash) || !/^[a-zA-Z0-9+/]+={0,2}$/u.test(payload) || payload.length % 4 !== 0) return 'mismatch'
  if (createHash('sha256').update(payload).digest('hex') !== hash) return 'mismatch'
  return Buffer.from(payload, 'base64')
}

function relayReadyInfo(data: Buffer): RemoteDaemonInfo | null {
  const text = relayText(data)
  const begin = 'DSHCTX_READY:'
  const marker = text.indexOf(begin)
  if (marker < 0) return null
  const start = marker + begin.length
  const end = text.indexOf(':END', start)
  if (end < 0) return null
  return daemonInfo(Buffer.from(text.slice(start, end), 'base64')) ?? {}
}

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

export function createPaseoRelayTransport(
  endpoint: string,
  runner?: CommandRunner,
  fallbackTerminal = true,
  socketFactory?: PaseoSocketFactory,
): RemoteTransport {
  const exec = runner ?? runCommand
  const hasSocket = socketFactory !== undefined || runner === undefined
  const createSocket: PaseoSocketFactory = socketFactory ?? createPaseoSocketSession
  const lifetime = new AbortController()
  let pending = Promise.resolve<unknown>(null)
  let terminal:
    | { name: string; id?: string; ready: false }
    | { name: string; id: string; ready: true; info: RemoteDaemonInfo }
    | null = null
  let socket: { session: PaseoSocketSession; info: RemoteDaemonInfo; worker: boolean } | null = null
  let socketDisabled = !hasSocket
  const call = (args: readonly string[], signal?: AbortSignal, timeoutMs = TERMINAL_TIMEOUT) => isRemoteEndpointArgument(endpoint)
    ? invoke(exec, 'paseo', ['--host', endpoint, ...args], timeoutMs, signal)
    : Promise.resolve(null)
  const cli = async (args: readonly string[], signal?: AbortSignal, timeoutMs?: number) => stdoutOf(await call(args, signal, timeoutMs))

  async function closeSocket(): Promise<void> {
    if (socket === null) return
    const current = socket.session
    socket = null
    await current.close()
  }

  async function connectSocket(signal: AbortSignal): Promise<RemoteDaemonInfo | 'fallback' | null> {
    if (socket !== null) return socket.info
    const session = createSocket(endpoint)
    if (session === null) {
      socketDisabled = true
      return 'fallback'
    }
    const outcome = await session.connect(signal)
    if (outcome.status === 'connected') {
      socket = { session, info: outcome.info, worker: false }
      return outcome.info
    }
    if (outcome.status === 'legacy' || outcome.status === 'fallback') {
      socketDisabled = true
      return 'fallback'
    }
    return null
  }

  async function ensureSocketWorker(signal: AbortSignal): Promise<PaseoSocketSession | 'fallback' | null> {
    const info = await connectSocket(signal)
    if (info === 'fallback' || info === null || socket === null) return info === 'fallback' ? 'fallback' : null
    if (socket.worker) return socket.session
    const { session } = socket
    const name = `dsh-ctx-sync-${randomBytes(8).toString('hex')}`
    const direct = await session.openTerminal({ cwd: '/', name, command: 'python3', args: ['-u', '-c', remoteProgram] }, signal)
    if (direct !== null) {
      socket.worker = true
      return session
    }
    if (isAborted(signal)) {
      await closeSocket()
      return null
    }
    const shell = await session.openTerminal({ cwd: '/', name: `dsh-ctx-sync-${randomBytes(8).toString('hex')}` }, signal)
    if (shell === null) {
      await closeSocket()
      if (isAborted(signal)) return null
      socketDisabled = true
      return 'fallback'
    }
    const boot = randomBytes(8).toString('hex')
    const bootToken = `DSHCTX_BOOT:${boot}`
    let tail = ''
    const booted = await session.sendTerminalAndWait(
      [relayLauncher(boot)],
      (latest) => {
        const window = tail + relayText(Buffer.from(latest))
        tail = window.slice(-96)
        return window.includes(bootToken) ? true : null
      },
      CAPTURE_TIMEOUT,
      signal,
    )
    if (booted !== true) {
      await closeSocket()
      if (isAborted(signal)) return null
      socketDisabled = true
      return 'fallback'
    }
    tail = ''
    const ready = await session.sendTerminalAndWait(
      relayBatches(relayLines(encodedScript, 'END')),
      (latest, all) => {
        const window = tail + relayText(Buffer.from(latest))
        tail = window.slice(-96)
        return window.includes(':END') ? relayReadyInfo(Buffer.from(all())) : null
      },
      CAPTURE_TIMEOUT,
      signal,
    )
    if (ready === null) {
      await closeSocket()
      if (isAborted(signal)) return null
      socketDisabled = true
      return 'fallback'
    }
    socket.worker = true
    return session
  }

  async function exchangeSocket(
    session: PaseoSocketSession,
    mode: RemoteMode,
    args: RemoteArgs,
    signal: AbortSignal,
  ): Promise<Buffer | 'error' | null> {
    for (let attempt = 0; attempt < FRAME_ATTEMPTS; attempt++) {
      const nonce = randomBytes(8).toString('hex')
      const input = gzipSync(JSON.stringify([mode, args, nonce])).toString('base64')
      const endMarker = `DSHCTX_END:${nonce}`
      const errMarker = `DSHCTX_ERR:${nonce}`
      let tail = ''
      const frame = await session.sendTerminalAndWait(
        relayBatches(relayLines(input, '.')),
        (latest, all) => {
          const window = tail + relayText(Buffer.from(latest))
          tail = window.slice(-96)
          if (!window.includes(endMarker) && !window.includes(errMarker)) return null
          return relayFrame(Buffer.from(all()), nonce)
        },
        SOCKET_EXCHANGE_TIMEOUT,
        signal,
      )
      if (frame !== 'mismatch') return frame
    }
    return null
  }

  async function pollCapture<T>(
    id: string, signal: AbortSignal, parse: (output: Buffer) => T | null,
  ): Promise<T | null> {
    const deadline = performance.now() + CAPTURE_TIMEOUT
    let backoff = 150
    while (true) {
      const remaining = Math.ceil(deadline - performance.now())
      if (remaining <= 0) return null
      const output = await cli(['terminal', 'capture', '-S', id], signal, remaining)
      if (output === null) return null
      const parsed = parse(output)
      if (parsed !== null) return parsed
      const wait = Math.min(backoff, deadline - performance.now())
      if (wait > 0) await delay(wait, null, { signal })
      backoff = Math.min(backoff * 2, 1000)
    }
  }

  async function sendBatches(id: string, batches: readonly string[], signal: AbortSignal): Promise<boolean> {
    for (const batch of batches) {
      if (await cli(['terminal', 'send-keys', '-l', id, batch], signal) === null) return false
    }
    return true
  }

  async function getTerminal(signal: AbortSignal): Promise<{ id: string; info: RemoteDaemonInfo } | undefined> {
    if (terminal !== null && !terminal.ready) await killTerminal()
    if (terminal !== null && terminal.ready) return { id: terminal.id, info: terminal.info }
    const name = `dsh-ctx-sync-${randomBytes(8).toString('hex')}`
    terminal = { name, ready: false }
    const row = asPlainObject(parseCliJson(await cli(['terminal', 'create', '--name', name, '--cwd', '/', '--json'])))
    const id = stringOf(row?.id) ?? stringOf(row?.terminalId)
    if (id === undefined || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u.test(id)) return undefined
    terminal = { name, id, ready: false }
    const boot = randomBytes(8).toString('hex')
    if (!(await sendBatches(id, [relayLauncher(boot)], signal))) return undefined
    if (await pollCapture(id, signal, output => relayText(output).includes(`DSHCTX_BOOT:${boot}`) ? true : null) === null) {
      return undefined
    }
    if (!(await sendBatches(id, relayBatches(relayLines(encodedScript, 'END')), signal))) return undefined
    const info = await pollCapture(id, signal, relayReadyInfo)
    if (info === null) return undefined
    terminal = { name, id, ready: true, info }
    return { id, info }
  }

  async function exchange(mode: RemoteMode, args: RemoteArgs, signal: AbortSignal): Promise<Buffer | 'error' | null> {
    const ready = await getTerminal(signal)
    if (ready === undefined) return null
    for (let attempt = 0; attempt < FRAME_ATTEMPTS; attempt++) {
      const nonce = randomBytes(8).toString('hex')
      const input = gzipSync(JSON.stringify([mode, args, nonce])).toString('base64')
      if (!(await sendBatches(ready.id, relayBatches(relayLines(input, '.')), signal))) return null
      const frame = await pollCapture(ready.id, signal, output => relayFrame(output, nonce))
      if (frame !== 'mismatch') return frame
    }
    return null
  }

  async function killTerminal(): Promise<void> {
    if (terminal === null) return
    const { id, name } = terminal
    terminal = { name, ready: false }
    const result = await call(['terminal', 'kill', id ?? name, '--json'])
    if (result === null) return
    const error = asPlainObject(asPlainObject(parseCliJson(Buffer.from(result.stderr)))?.error)
    if (result.code === 0 || error?.code === 'TERMINAL_NOT_FOUND') terminal = null
  }

  const readCli: RemoteRead = (mode, args, signal) => {
    const combined = signal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, signal])
    const task = pending.then(async () => {
      if (combined.aborted) return null
      const data = await exchange(mode, args, combined).catch(() => null)
      if (data === null) await killTerminal()
      return data === 'error' ? null : data
    })
    pending = task.then(() => null)
    return task
  }

  const readSocket: RemoteRead = (mode, args, signal) => {
    const combined = signal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, signal])
    const task = pending.then(async () => {
      if (combined.aborted) return null
      const session = await ensureSocketWorker(combined).catch(() => null)
      if (session === null || session === 'fallback') return null
      const data = await exchangeSocket(session, mode, args, combined).catch(() => null)
      if (data === null) await closeSocket()
      return data === 'error' ? null : data
    })
    pending = task.then(() => null)
    return task
  }

  const ensureSocketReady = (signal?: AbortSignal): Promise<boolean> => {
    if (socket !== null && socket.worker) return Promise.resolve(true)
    const combined = signal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, signal])
    const task = pending.then(async () => {
      if (combined.aborted) return false
      const session = await ensureSocketWorker(combined).catch(() => null)
      return session !== null && session !== 'fallback'
    })
    pending = task.then(() => null)
    return task
  }

  return {
    kind: 'relay',
    async probe(signal) {
      const combined = signal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, signal])
      if (!socketDisabled) {
        const socketTask = pending.then(async () => {
          if (combined.aborted) return null
          return connectSocket(combined).catch(() => 'fallback' as const)
        })
        pending = socketTask.then(() => null)
        const outcome = await socketTask
        if (outcome !== 'fallback') return outcome
      }
      const status = await call(['status', '--json'], combined)
      const parsed = asPlainObject(parseCliJson(status === null ? null : status.stdout))
      if (parsed !== null && parsed.error === undefined && parsed.connectedDaemon !== undefined && parsed.connectedDaemon !== 'reachable') {
        return null
      }
      const direct = daemonInfo(status === null ? null : status.stdout)
      if (direct !== null || combined.aborted || !fallbackTerminal) return direct
      const task = pending.then(async () => {
        if (combined.aborted) return null
        const ready = await getTerminal(combined).catch(() => undefined)
        if (ready === undefined) {
          await killTerminal()
          return null
        }
        return ready.info
      })
      pending = task.then(() => null)
      return task
    },
    listFiles(filter, signal) {
      if (socketDisabled) return listFiles(readCli, RELAY_LIST_BYTES, filter?.sessionIds, filter?.prefixes, signal)
      return ensureSocketReady(signal).then(ready => ready
        ? listFiles(readSocket, SOCKET_LIST_BYTES, filter?.sessionIds, filter?.prefixes, signal)
        : socketDisabled
          ? listFiles(readCli, RELAY_LIST_BYTES, filter?.sessionIds, filter?.prefixes, signal)
          : null)
    },
    readChunk(entry, offset, maxBytes, signal) {
      if (socketDisabled) return readChunk(readCli, RELAY_BYTES, entry, offset, maxBytes, signal, RELAY_WIRE_BYTES)
      return ensureSocketReady(signal).then(ready => ready
        ? readChunk(readSocket, SOCKET_CHUNK_BYTES, entry, offset, maxBytes, signal, undefined, 6)
        : socketDisabled
          ? readChunk(readCli, RELAY_BYTES, entry, offset, maxBytes, signal, RELAY_WIRE_BYTES)
          : null)
    },
    readBatch(entries, signal) {
      if (socketDisabled) return readBatch(readCli, RELAY_BATCH_BYTES, entries, signal)
      return ensureSocketReady(signal).then(ready => ready
        ? readBatch(readSocket, SOCKET_BATCH_BYTES, entries, signal, 6)
        : socketDisabled
          ? readBatch(readCli, RELAY_BATCH_BYTES, entries, signal)
          : null)
    },
    async dispose() {
      lifetime.abort()
      const cleanup = pending.then(async () => {
        await closeSocket()
        await killTerminal()
      })
      pending = cleanup
      await cleanup
    },
  }
}

export function createRemoteTransport(spec: RemotePaseoSpec, runner?: CommandRunner): RemoteTransport {
  if (spec.transport === 'ssh') return createSshTransport(spec.endpoint, runner)
  const relay = createPaseoRelayTransport(spec.endpoint, runner, spec.sshTarget === undefined)
  if (spec.sshTarget === undefined) return relay
  const ssh = createSshTransport(spec.sshTarget, runner)
  let disposed = false
  return {
    ...ssh,
    kind: relay.kind,
    async probe(signal) {
      const info = await relay.probe(signal)
      return disposed ? null : info ?? ssh.probe(signal)
    },
    dispose() {
      disposed = true
      return relay.dispose?.()
    },
  }
}
