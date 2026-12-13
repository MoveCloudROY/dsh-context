import { spawn } from 'node:child_process'
import { Buffer } from 'node:buffer'
import { createHash, randomBytes } from 'node:crypto'
import { chmod, link, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import {
  ALLOWED_MAX_FILE_BYTES,
  createPaseoRelayTransport,
  createRemoteTransport,
  createSshTransport,
  isAllowedRemoteRelPath,
  parseCliJson,
  parseSshTarget,
  runCommand,
} from '../../src/host/external/remoteTransport'
import type { CommandResult, CommandRunner, RemotePaseoSpec } from '../../src/host/external/remoteTypes'

const uuid = '13572468-1357-abcd-2468-0123456789ab'
const home = "/home/remote's work"
const sample = { relPath: 'paseo/agents/proj/agent.json', absPath: home + '/.paseo/agents/proj/agent.json' }
const shellId = 'remote-terminal-id'
const relayEndpoint = 'https://relay.test/#offer=test'
const empty = Buffer.alloc(0)
const expectedSshFlags = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'StrictHostKeyChecking=accept-new']
const relayBytes = 32 * 1024

const canonicalPtyDriver = String.raw`
import os, pty, select, subprocess, sys, termios

master, slave = pty.openpty()
attributes = termios.tcgetattr(slave)
attributes[3] = attributes[3] | termios.ICANON | termios.ECHO
termios.tcsetattr(slave, termios.TCSANOW, attributes)
shell = subprocess.Popen(["sh"], stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
os.set_blocking(master, False)
stdin_fd = sys.stdin.fileno()
try:
    while True:
        ready, _, _ = select.select([master, stdin_fd], [], [], 0.2)
        if stdin_fd in ready:
            chunk = os.read(stdin_fd, 4096)
            if not chunk:
                break
            os.write(master, chunk)
        if master in ready:
            try:
                out = os.read(master, 65536)
            except OSError:
                break
            if not out:
                break
            sys.stdout.buffer.write(out)
            sys.stdout.buffer.flush()
finally:
    os.close(master)
    shell.terminate()
    shell.wait(timeout=5)
`

function result(stdout: string | Buffer = empty, code = 0): CommandResult {
  return { stdout: Buffer.from(stdout), stderr: '', code }
}

function processMock(stdout: string | Buffer = empty, code = 0) {
  return vi.fn<CommandRunner>().mockResolvedValue(result(stdout, code))
}

function chunk(size: number, data: Buffer | string): Buffer {
  const header = Buffer.alloc(8)
  header.writeBigUInt64BE(BigInt(size))
  return Buffer.concat([header, gzipSync(data)])
}

function listing(files: unknown[], more = false): Buffer {
  return gzipSync(JSON.stringify({ files, more }))
}

function fileRow(relPath: string, physical: string, sessionId: string | null = null) {
  return [relPath, home + '/' + physical, 4, 1_100.5, 5, sessionId]
}

function shellFrame(nonce: string, data: Buffer, digest?: string, wrapped = false): string {
  const payload = data.toString('base64')
  const hash = digest ?? createHash('sha256').update(payload).digest('hex')
  const begin = 'DSHCTX_BEGIN:' + nonce + ':' + hash
  const end = 'DSHCTX_END:' + nonce
  if (!wrapped) return '\n' + begin + '\n' + payload + '\n' + end + '\n'
  const lines = [begin, payload, end].flatMap(line => line.match(/.{1,17}/gu) ?? [])
  return '\u001b[32m' + lines.map(line => line.padEnd(20)).join('\r\n') + '\u001b[0m'
}

function relayRunner(options: {
  capture?: (nonce: string) => CommandResult | Promise<CommandResult>
  create?: CommandResult | Promise<CommandResult>
  send?: CommandResult | ((call: number, text: string) => CommandResult)
  boot?: CommandResult | (() => CommandResult | null)
  ready?: CommandResult | (() => CommandResult | null)
  kill?: CommandResult
  status?: CommandResult
} = {}) {
  let stage: 'boot' | 'ready' | 'run' = 'boot'
  let boot = ''
  let buffer = ''
  let nonce = ''
  let sendCalls = 0
  const defaultReady = 'DSHCTX_READY:' + Buffer.from('{"hostname":"remote","serverId":"srv_ready"}').toString('base64') + ':END\n'
  const runner = vi.fn<CommandRunner>().mockImplementation((_command, args) => {
    const [, , family, action, flag] = args
    if (family === 'status') return Promise.resolve(options.status ?? result('{"serverId":"srv_demo","connectedDaemon":"reachable"}'))
    switch (action) {
      case 'create':
        stage = 'boot'
        boot = ''
        buffer = ''
        nonce = ''
        return Promise.resolve(options.create ?? result(JSON.stringify({ id: shellId })))
      case 'send-keys':
        if (flag === '-l') {
          const text = args[6]
          sendCalls++
          if (stage === 'boot') {
            boot = /BOOT:([a-f0-9]{16})/u.exec(text)?.[1] ?? ''
          } else if (stage === 'run') {
            buffer += text
            const lines = buffer.split('\n').map(line => line.trim()).filter(Boolean)
            if (lines.at(-1) === '.') {
              const decoded = JSON.parse(gunzipSync(Buffer.from(lines.slice(0, -1).join(''), 'base64')).toString()) as [string, unknown[], string]
              nonce = decoded[2]
              buffer = ''
            }
          }
          return Promise.resolve(typeof options.send === 'function' ? options.send(sendCalls, text) : options.send ?? result())
        }
        return Promise.resolve(result())
      case 'capture':
        if (stage === 'boot') {
          const override = typeof options.boot === 'function' ? options.boot() : options.boot
          const response = override ?? result(`DSHCTX_BOOT:${boot}\n`)
          if (response.code === 0 && response.stdout.toString().includes(`DSHCTX_BOOT:${boot}`)) stage = 'ready'
          return Promise.resolve(response)
        }
        if (stage === 'ready') {
          const override = typeof options.ready === 'function' ? options.ready() : options.ready
          const response = override ?? result(defaultReady)
          if (response.code === 0 && response.stdout.toString().includes('DSHCTX_READY:') && response.stdout.toString().includes(':END')) stage = 'run'
          return Promise.resolve(response)
        }
        return Promise.resolve(options.capture?.(nonce) ?? result(shellFrame(nonce, listing([]))))
      case 'kill': return Promise.resolve(options.kill ?? result())
      default: throw new Error('Unexpected terminal operation')
    }
  })
  return runner
}

function relayActions(runner: ReturnType<typeof relayRunner>) {
  return runner.mock.calls.map(([, args]) => args.slice(2, 4).join(' '))
}

describe('remote path allowlist', () => {
  it.each([
    'paseo/projects/projects.json',
    'paseo/projects/workspaces.json',
    'paseo/agents/repo.one/agent-one.json',
    'claude/projects/-home-demo/' + uuid + '.jsonl',
    'claude/projects/-home-demo/' + uuid + '/subagents/agent-A_3.jsonl',
    'codex/sessions/2026/12/31/rollout-demo.jsonl',
    'codex/archived_sessions/old.jsonl',
    'antigravity/brain/id/.system_generated/logs/transcript.jsonl',
    'antigravity/brain/id/.system_generated/logs/transcript_full.jsonl',
  ])('permits %s', path => {
    expect(isAllowedRemoteRelPath(path)).toBe(true)
  })

  it.each([
    '/paseo/projects/projects.json',
    'paseo/projects//workspaces.json',
    'paseo/agents/../agent.json',
    'paseo/agents/./agent.json',
    'paseo/agents/a..b/agent.json',
    'paseo/agents/group\\child/agent.json',
    'paseo/agents/group/agent\u0000.json',
    'paseo/agents/group/agent.json\n',
    'paseo/agents/group/agent.tmp.json',
    'paseo/agents/group/CoNfIg.json',
    'paseo/agents/group/daemon-keypair.json',
    'paseo/agents/group/push-tokens.json',
    'paseo/agents/group/local-credential.json',
    'codex/archived_sessions/Auth.jsonl',
    'codex/sessions/2026/13/31/rollout-demo.jsonl',
    'claude/projects/-home-demo/invalid.jsonl',
    'claude/projects/-home-demo/' + uuid + '/subagents/agent-_.jsonl',
    'antigravity/brain/id/.system_generated/logs/other.jsonl',
  ])('rejects %s', path => {
    expect(isAllowedRemoteRelPath(path)).toBe(false)
  })
})

describe('SSH transport', () => {
  it.each([
    ['server.test', { target: 'server.test' }],
    ['alice@server.test', { target: 'alice@server.test' }],
    ['SSH://alice@server.test:002222', { target: 'alice@server.test', port: 2222 }],
    ['ssh://[2001:db8::1]:65535', { target: '2001:db8::1', port: 65535 }],
    ['alice@[::1]', { target: 'alice@::1' }],
  ])('parses %s', (raw, parsed) => {
    expect(parseSshTarget(raw)).toEqual(parsed)
  })

  it.each(['', '-oProxyCommand=bad', 'a b', 'a\u0000b', '$(bad)', 'host;bad', 'u@-host', '-u@host',
    'ssh://host:0', 'ssh://host:65536', 'host:22', 'ssh://host/', 'ssh://u:p@host', 'ssh://[abcd]:22',
  ])('rejects SSH target %s', raw => {
    expect(parseSshTarget(raw)).toBeNull()
  })

  it('probes using a single SSH command with optional port and omitted missing fields', async () => {
    const runner = processMock('{"homeDir":"/home/demo","hostname":"remote","serverId":"srv_id","version":"0.14.0"}')
    const ssh = createSshTransport('ssh://u@host:233', runner)
    expect(ssh.kind).toBe('ssh')
    expect(await ssh.probe()).toEqual({ homeDir: '/home/demo', hostname: 'remote', serverId: 'srv_id', version: '0.14.0' })
    expect(runner).toHaveBeenCalledExactlyOnceWith('ssh',
      [...expectedSshFlags, '-p', '233', '--', 'u@host', expect.stringContaining('"probe"')], { timeoutMs: 15_000 })
    runner.mockResolvedValueOnce(result('{}')).mockResolvedValueOnce(result('not-json')).mockRejectedValueOnce(new Error('offline'))
    expect(await ssh.probe()).toEqual({})
    expect(await ssh.probe()).toBeNull()
    expect(await ssh.probe()).toBeNull()
    expect(await createSshTransport('-proxy', runner).probe()).toBeNull()
    expect(runner).toHaveBeenCalledTimes(4)
  })

  it('reads all manifest pages and filters native sessions without dropping shared indexes', async () => {
    const antigravity = 'antigravity/brain/ag-id/.system_generated/logs/transcript.jsonl'
    const claude = 'claude/projects/repo/' + uuid
    const codex = 'codex/sessions/2026/12/04/rollout-alternate-name.jsonl'
    const archived = 'codex/archived_sessions/other.jsonl'
    const index = 'paseo/projects/projects.json'
    const first = [
      fileRow(antigravity, '.gemini/antigravity-cli/brain/ag-id/.system_generated/logs/transcript.jsonl'),
      fileRow(claude + '.jsonl', '.' + claude + '.jsonl'),
      fileRow(claude + '/subagents/agent-child.jsonl', '.' + claude + '/subagents/agent-child.jsonl'),
    ]
    const second = [
      fileRow(archived, '.' + archived),
      fileRow(codex, '.' + codex, 'native-codex-id'),
      fileRow(sample.relPath, '.' + sample.relPath),
      fileRow(index, '.' + index),
    ]
    const runner = processMock(listing(second)).mockResolvedValueOnce(result(listing(first, true)))
    const ssh = createSshTransport('u@host', runner)
    expect(await ssh.listFiles({ sessionIds: new Set([uuid, 'ag-id', 'native-codex-id']) })).toEqual(
      [first[0], first[1], first[2], second[1], second[3]].map(([relPath, absPath, size, mtimeMs, ino]) =>
        ({ relPath, absPath, size, mtimeMs, ino })),
    )
    expect(runner.mock.calls[1][1].at(-1)).toContain(claude + '/subagents/agent-child.jsonl')
    runner.mockResolvedValueOnce(result(listing(first)))
    expect(await ssh.listFiles({ sessionIds: new Set(['agent-child']) })).toEqual([
      { relPath: claude + '/subagents/agent-child.jsonl', absPath: home + '/.' + claude + '/subagents/agent-child.jsonl', size: 4,
        mtimeMs: 1_100.5, ino: 5 },
    ])
    expect(await ssh.listFiles()).toHaveLength(second.length)
  })

  it('rejects broken or incomplete pages', async () => {
    const row = fileRow(sample.relPath, '.' + sample.relPath)
    const withField = (field: number, value: unknown) => row.map((current, index) => index === field ? value : current)
    const runner = processMock()
    const ssh = createSshTransport('u@host', runner)
    for (const output of [
      listing([], true), listing([row, row]), empty, gzipSync('{"files":[]}'), gzipSync('{"more":false}'),
      listing([null]), listing([withField(0, 11)]), listing([withField(0, '../bad')]),
      listing([withField(1, true)]), listing([withField(1, '/etc/secrets')]), listing([withField(1, 'relative')]),
      listing([withField(1, '/home//.paseo/agents/proj/agent.json')]),
      listing([withField(1, '/ho\\me/.paseo/agents/proj/agent.json')]),
      ...['big', -1, 0.5, ALLOWED_MAX_FILE_BYTES + 1].map(size => listing([withField(2, size)])),
      listing([withField(3, 'yesterday')]), gzipSync('{"more":false,"files":[["' + sample.relPath + '","' + sample.absPath + '",4,1e309,1]]}'),
      ...['1', -1, 0.5].map(ino => listing([withField(4, ino)])),
    ]) {
      runner.mockResolvedValueOnce(result(output))
      expect(await ssh.listFiles()).toBeNull()
    }
    runner.mockResolvedValueOnce(result('', 1))
    expect(await ssh.listFiles()).toBeNull()
    const aborted = AbortSignal.abort()
    const totalCalls = runner.mock.calls.length
    expect(await ssh.listFiles(undefined, aborted)).toBeNull()
    expect(runner).toHaveBeenCalledTimes(totalCalls)
  })

  it.each([[1, 1024], [2048, 33]])('bounds manifest pagination with %i rows per page', async (rows, pageLimit) => {
    let index = 0
    const runner = vi.fn<CommandRunner>().mockImplementation(() => {
      const files = Array.from({ length: rows }, () => {
        const path = 'paseo/agents/proj/' + String(index++).padStart(6, '0') + '.json'
        return fileRow(path, '.' + path)
      })
      return Promise.resolve(result(listing(files, true)))
    })
    const ssh = createSshTransport('u@host', runner)
    expect(await ssh.listFiles()).toBeNull()
    expect(runner).toHaveBeenCalledTimes(pageLimit)
  })

  it('reads bounded chunks with exact EOF and guards against oversized or inconsistent data', async () => {
    const runner = processMock(chunk(7, 'abc'))
    const ssh = createSshTransport('u@host', runner)
    expect(await ssh.readChunk(sample, 0, 3)).toEqual({ data: Buffer.from('abc'), size: 7, eof: false })
    expect(runner.mock.calls[0][1].at(-1)).toContain(String.raw`remote'\''s work`)
    runner.mockResolvedValueOnce(result(chunk(7, 'defg'))).mockResolvedValueOnce(result(chunk(7, empty)))
    expect(await ssh.readChunk(sample, 3, 4)).toEqual({ data: Buffer.from('defg'), size: 7, eof: true })
    expect(await ssh.readChunk(sample, 9, 1)).toEqual({ data: empty, size: 7, eof: true })
    for (const output of [empty, chunk(3, 'gzip-bomb'), chunk(3, 'a'), chunk(ALLOWED_MAX_FILE_BYTES + 1, 'abc')]) {
      runner.mockResolvedValueOnce(result(output))
      expect(await ssh.readChunk(sample, 0, 3)).toBeNull()
    }
    for (const [offset, maxBytes] of [[-1, 1], [0.5, 1], [0, 0], [0, Infinity], [0, 4 * 1024 * 1024 + 1]]) {
      expect(await ssh.readChunk(sample, offset, maxBytes)).toBeNull()
    }
    expect(await ssh.readChunk({ ...sample, relPath: 'paseo/agents/proj/config.json' }, 0, 3)).toBeNull()
    expect(await ssh.readChunk({ ...sample, absPath: '/etc/passwd' }, 0, 3)).toBeNull()
    expect(await ssh.readChunk(sample, 0, 3, AbortSignal.abort())).toBeNull()
    expect(runner).toHaveBeenCalledTimes(7)
    const controller = new AbortController()
    runner.mockImplementationOnce(() => {
      controller.abort()
      return Promise.resolve(result(chunk(7, 'abc')))
    })
    expect(await ssh.readChunk(sample, 0, 3, controller.signal)).toBeNull()
  })
})

describe('Paseo relay transport', () => {
  it('probes separately and reuses one lazy terminal for concurrent reads', async () => {
    let frames = 0
    const runner = relayRunner({
      status: result('{"serverId":"srv","hostname":"build","home":"/paseo","daemonVersion":"0.14.0"}'),
      capture: nonce => result(shellFrame(nonce, ++frames === 1 ? listing([]) : chunk(9, 'abc'), undefined, true)),
    })
    const relay = createPaseoRelayTransport(relayEndpoint, runner)
    expect(relay.kind).toBe('relay')
    expect(await relay.probe()).toEqual({ serverId: 'srv', hostname: 'build', homeDir: '/paseo', version: '0.14.0' })
    expect(runner).toHaveBeenCalledExactlyOnceWith('paseo', ['--host', relayEndpoint, 'status', '--json'], {
      timeoutMs: 30_000, signal: expect.any(AbortSignal),
    })
    expect(await Promise.all([relay.listFiles(), relay.readChunk(sample, 6, 3)])).toEqual([
      [], { data: Buffer.from('abc'), size: 9, eof: true },
    ])
    await Promise.all([relay.dispose?.(), relay.dispose?.()])
    const actions = relayActions(runner)
    expect(actions[0]).toBe('status --json')
    expect(actions[1]).toBe('terminal create')
    expect(actions.filter(action => action === 'terminal create')).toHaveLength(1)
    expect(actions.filter(action => action === 'terminal capture')).toHaveLength(4)
    expect(actions.at(-1)).toBe('terminal kill')
    expect(runner.mock.calls[1][1]).toEqual([
      '--host', relayEndpoint, 'terminal', 'create', '--name', expect.stringMatching(/^dsh-ctx-sync-[a-f0-9]{16}$/u), '--cwd', '/', '--json',
    ])
    expect(runner.mock.calls.at(-1)?.[1]).toEqual(['--host', relayEndpoint, 'terminal', 'kill', shellId, '--json'])
    expect(await relay.listFiles()).toBeNull()
  })

  it('allows Relay reads up to the scrollback cap, splits long payloads within PTY limits and keeps the worker alive on remote file errors', async () => {
    const bytes = Buffer.alloc(relayBytes, 7)
    let calls = 0
    const runner = relayRunner({
      create: result('18:53:40 [desktop] app startup\n{"terminalId":"fallback-id"}\n'),
      capture: nonce => {
        calls++
        if (calls === 1) return result(shellFrame(nonce, chunk(relayBytes + 1, bytes)))
        if (calls === 2) return result(`DSHCTX_ERR:${nonce}\n`)
        return result(shellFrame(nonce, listing([])))
      },
    })
    const relay = createPaseoRelayTransport(relayEndpoint, runner)
    const deep = { ...sample, absPath: '/long-directory'.repeat(80) + sample.absPath }
    expect(await relay.readChunk(deep, 0, 4 * 1024 * 1024)).toEqual({ data: bytes, size: relayBytes + 1, eof: false })
    const literalSends = runner.mock.calls.filter(([, args]) => args[3] === 'send-keys' && args[4] === '-l').map(([, args]) => args[6])
    for (const batch of literalSends) {
      expect(Buffer.byteLength(batch)).toBeLessThanOrEqual(768)
      expect(Math.max(...batch.split('\n').map(line => Buffer.byteLength(line)))).toBeLessThanOrEqual(250)
    }
    const afterReady = runner.mock.calls.findIndex(([, args], index) =>
      args[3] === 'capture' && index > runner.mock.calls.findIndex(([, first]) => first[3] === 'capture'))
    const requestPayload = runner.mock.calls
      .slice(afterReady + 1)
      .filter(([, args]) => args[3] === 'send-keys' && args[4] === '-l')
      .map(([, args]) => args[6])
      .join('')
      .split('\n')
      .map(line => line.trim())
      .filter(line => line !== '' && line !== '.')
      .join('')
    expect(JSON.parse(gunzipSync(Buffer.from(requestPayload, 'base64')).toString())).toEqual([
      'chunk', [deep.relPath, deep.absPath, 0, 512 * 1024, 56 * 1024], expect.stringMatching(/^[a-f0-9]{16}$/u),
    ])
    expect(await relay.readChunk(sample, 0, 16)).toBeNull()
    expect(await relay.listFiles()).toEqual([])
    expect(relayActions(runner).filter(action => action === 'terminal create')).toHaveLength(1)
    expect(relayActions(runner).filter(action => action === 'terminal kill')).toHaveLength(0)
    await relay.dispose?.()

    const badChunk = relayRunner({
      capture: nonce => result(shellFrame(nonce, chunk(10, empty))),
    })
    const relayBad = createPaseoRelayTransport(relayEndpoint, badChunk)
    expect(await relayBad.readChunk(sample, 0, 10)).toBeNull()
    await relayBad.dispose?.()
  })

  it('parses CLI JSON even when desktop launcher logs precede stdout', () => {
    expect(parseCliJson(null)).toBeNull()
    expect(parseCliJson(Buffer.from('   '))).toBeNull()
    expect(parseCliJson(Buffer.from('{"ok":true}'))).toEqual({ ok: true })
    expect(parseCliJson(Buffer.from('[desktop] startup\n{bad\n[1,2]\n'))).toEqual([1, 2])
    expect(parseCliJson(Buffer.from('[desktop] startup\nnot-json\n'))).toBeNull()
  })

  it('polls incomplete frames, ignores other nonces and retries digest mismatches twice', async () => {
    let captures = 0
    let bootPolls = 0
    let readyPolls = 0
    const nonces: string[] = []
    const runner = relayRunner({
      boot: () => ++bootPolls === 1 ? result('starting zsh...') : null,
      ready: () => ++readyPolls === 1 ? result('loading...') : null,
      capture: nonce => {
        nonces.push(nonce)
        captures++
        if (captures === 1) return result('DSHCTX_BEGIN:' + nonce + ':' + '0'.repeat(64) + '\npartial')
        if (captures === 2) return result(shellFrame('unrelated', listing([])))
        if (captures === 3) return result(shellFrame(nonce, listing([]), '0'.repeat(64)))
        if (captures === 4) return result(shellFrame(nonce, listing([]), 'invalid'))
        return result(shellFrame(nonce, listing([])))
      },
    })
    const relay = createPaseoRelayTransport(relayEndpoint, runner)
    expect(await relay.listFiles()).toEqual([])
    expect(new Set(nonces)).toHaveLength(3)
    expect(nonces[0]).toBe(nonces[2])
    await relay.dispose?.()
  })

  it('stops after three malformed frames', async () => {
    for (const capture of [
      (nonce: string) => result(shellFrame(nonce, listing([]), '0'.repeat(64)).replace('H4sI', '!!!!!')),
      (nonce: string) => result(shellFrame(nonce, listing([])).replace(/\n(H4sI).*?\n/u, '\nABC\n')),
    ]) {
      const runner = relayRunner({ capture })
      const relay = createPaseoRelayTransport(relayEndpoint, runner)
      expect(await relay.listFiles()).toBeNull()
      expect(relayActions(runner).filter(action => action === 'terminal capture')).toHaveLength(5)
      expect(relayActions(runner).at(-1)).toBe('terminal kill')
      await relay.dispose?.()
    }
  })

  it('probes via status error details or falls back to persistent terminal bootstrap when status times out', async () => {
    const detailsRunner = relayRunner({
      status: result('{"error":{"code":"DAEMON_REQUEST_TIMEOUT","details":{"connectedDaemon":"reachable","serverId":"srv_det","daemonVersion":"0.14.0"}}}', 1),
    })
    const fromDetails = createPaseoRelayTransport(relayEndpoint, detailsRunner)
    expect(await fromDetails.probe()).toEqual({ serverId: 'srv_det', version: '0.14.0' })
    expect(relayActions(detailsRunner)).toEqual(['status --json'])

    const timeoutRunner = relayRunner({
      status: result('{"error":{"code":"DAEMON_UNREACHABLE","message":"Connection timed out"}}', 1),
    })
    const fallback = createPaseoRelayTransport(relayEndpoint, timeoutRunner)
    expect(await fallback.probe()).toEqual({ hostname: 'remote', serverId: 'srv_ready' })
    expect(await fallback.listFiles({ prefixes: ['paseo'] })).toEqual([])
    expect(relayActions(timeoutRunner).filter(action => action === 'terminal create')).toHaveLength(1)
    await fallback.dispose?.()

    const badReady = relayRunner({
      status: result('', 1),
      ready: result('DSHCTX_READY:not-json:END\n'),
    })
    const fallbackEmpty = createPaseoRelayTransport(relayEndpoint, badReady)
    expect(await fallbackEmpty.probe()).toEqual({})
    await fallbackEmpty.dispose?.()

    const failedFallback = relayRunner({ status: result('', 1), create: result('', 1) })
    const failed = createPaseoRelayTransport(relayEndpoint, failedFallback)
    expect(await failed.probe()).toBeNull()
    await failed.dispose?.()
  })

  it('reads validated file batches over SSH and Relay and rejects malformed batch payloads', async () => {
    const batchPayload = (rows: unknown) => gzipSync(JSON.stringify(rows))
    const sshRunner = processMock(batchPayload([[sample.relPath, 3, Buffer.from('abc').toString('base64')]]))
    const ssh = createSshTransport('u@host', sshRunner)
    expect(await ssh.readBatch?.([sample, { relPath: '../bad', absPath: '/etc/passwd' }])).toEqual([
      { relPath: sample.relPath, size: 3, data: Buffer.from('abc') },
    ])
    expect(await ssh.readBatch?.([{ relPath: '../bad', absPath: '/etc/passwd' }])).toEqual([])
    for (const bad of [
      batchPayload('not-array'),
      batchPayload([null]),
      batchPayload([['paseo/agents/proj/other.json', 1, 'YQ==']]),
      batchPayload([[sample.relPath, -1, '']]),
      batchPayload([[sample.relPath, 1, 123]]),
      batchPayload([[sample.relPath, 5, Buffer.from('ab').toString('base64')]]),
      batchPayload([[sample.relPath, 1, 'YQ=='], [sample.relPath, 1, 'Yg==']]),
    ]) {
      sshRunner.mockResolvedValueOnce(result(bad))
      expect(await ssh.readBatch?.([sample])).toBeNull()
    }
    const sampleTwo = { relPath: 'paseo/agents/proj/two.json', absPath: `${home}/.paseo/agents/proj/two.json` }
    sshRunner.mockResolvedValueOnce(result(batchPayload([[sample.relPath, 1, 'YQ=='], [sample.relPath, 1, 'Yg==']])))
    expect(await ssh.readBatch?.([sample, sampleTwo])).toBeNull()
    sshRunner.mockResolvedValueOnce(result('', 1))
    expect(await ssh.readBatch?.([sample])).toBeNull()

    const relayRun = relayRunner({
      capture: nonce => result(shellFrame(nonce, batchPayload([[sample.relPath, 2, Buffer.from('ok').toString('base64')]]))),
    })
    const relay = createPaseoRelayTransport(relayEndpoint, relayRun)
    expect(await relay.readBatch?.([sample])).toEqual([{ relPath: sample.relPath, size: 2, data: Buffer.from('ok') }])
    await relay.dispose?.()
  })

  it.each([true, false])('polls within a shared deadline when a frame arrives: %s', async (delivered) => {
    let now = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    const runner = relayRunner({
      capture: nonce => {
        now += 15_000
        return delivered && now === 30_000 ? result(shellFrame(nonce, listing([]))) : result('shell prompt')
      },
    })
    const relay = createPaseoRelayTransport(relayEndpoint, runner)
    try {
      expect(await relay.listFiles()).toEqual(delivered ? [] : null)
      const captures = runner.mock.calls.filter(([, args]) => args[3] === 'capture').slice(2)
      expect(captures.map(([, , options]) => options?.timeoutMs)).toEqual([25_000, 10_000])
    } finally {
      clock.mockRestore()
      await relay.dispose?.()
    }
  })

  it('cleans up partial create and failed terminal commands', async () => {
    const configs = [
      { create: result('{"id":"-other-terminal"}') },
      { create: result('invalid json'), kill: result('', 1) },
      { send: result('', 1) },
      { boot: result('', 1) },
      { send: (call: number) => call === 2 ? result('', 1) : result() },
      { ready: result('', 1) },
      { send: (_call: number, text: string) => text.endsWith('\n.\n') ? result('', 1) : result() },
      { capture: () => result('', 1) },
    ]
    for (const options of configs) {
      const runner = relayRunner(options)
      const relay = createPaseoRelayTransport(relayEndpoint, runner)
      expect(await relay.listFiles()).toBeNull()
      const create = runner.mock.calls[0][1]
      const kill = runner.mock.calls.at(-1)?.[1]
      expect(kill?.slice(2)).toEqual(['terminal', 'kill', 'create' in options ? create[5] : shellId, '--json'])
      await relay.dispose?.()
      expect(relayActions(runner).filter(action => action === 'terminal kill')).toHaveLength('kill' in options ? 2 : 1)
    }
  })

  it('retries cleanup before using a fresh terminal after a failed exchange', async () => {
    const runner = relayRunner()
    const dispatch = runner.getMockImplementation()
    let kills = 0
    let captures = 0
    runner.mockImplementation((command, args, options) => {
      if (args[3] === 'kill' && ++kills === 1) return Promise.resolve(result('', 1))
      if (args[3] === 'capture' && ++captures === 3) return Promise.resolve(result('', 1))
      return dispatch?.(command, args, options) ?? Promise.resolve(result('', 1))
    })
    const relay = createPaseoRelayTransport(relayEndpoint, runner)
    expect(await relay.listFiles()).toBeNull()
    expect(await relay.listFiles()).toEqual([])
    await relay.dispose?.()
    expect(relayActions(runner).filter(action => action === 'terminal create')).toHaveLength(2)
    expect(relayActions(runner).filter(action => action === 'terminal kill')).toHaveLength(3)
  })

  it('can reconnect after Paseo confirms a partially created terminal is absent', async () => {
    const runner = relayRunner({ kill: { stdout: empty, stderr: '{"error":{"code":"TERMINAL_NOT_FOUND"}}', code: 1 } })
    runner.mockRejectedValueOnce(new Error('offline'))
    const relay = createPaseoRelayTransport(relayEndpoint, runner)
    expect(await relay.listFiles()).toBeNull()
    expect(await relay.listFiles()).toEqual([])
    await relay.dispose?.()
    expect(relayActions(runner).filter(action => action === 'terminal create')).toHaveLength(2)
    expect(relayActions(runner).filter(action => action === 'terminal kill')).toHaveLength(2)
  })

  it('aborts capture and still kills the terminal, even when disposed during creation', async () => {
    const controller = new AbortController()
    const runner = relayRunner({
      capture: () => {
        setTimeout(() => { controller.abort() }, 10)
        return result('incomplete')
      },
    })
    const relay = createPaseoRelayTransport(relayEndpoint, runner)
    expect(await relay.listFiles(undefined, controller.signal)).toBeNull()
    expect(relayActions(runner).at(-1)).toBe('terminal kill')
    expect(runner.mock.calls.at(-1)?.[2]).toEqual({ timeoutMs: 30_000 })

    let finishCreate: (output: CommandResult) => void = () => undefined
    const opened = new Promise<CommandResult>(resolve => { finishCreate = resolve })
    const creating = relayRunner({ create: opened })
    const next = createPaseoRelayTransport(relayEndpoint, creating)
    const list = next.listFiles()
    await Promise.resolve()
    const dispose = next.dispose?.()
    finishCreate(result(JSON.stringify({ id: shellId })))
    expect(await list).toBeNull()
    await dispose
    expect(relayActions(creating)).toEqual(['terminal create', 'terminal kill'])
  })

  it('rejects flag endpoints and aborts probes without executing anything', async () => {
    const runner = relayRunner()
    const relay = createPaseoRelayTransport('--help', runner)
    expect(await relay.probe()).toBeNull()
    expect(await relay.listFiles()).toBeNull()
    await relay.dispose?.()
    const valid = createPaseoRelayTransport(relayEndpoint, runner)
    expect(await valid.probe(AbortSignal.abort())).toBeNull()
    expect(runner).not.toHaveBeenCalled()
    expect(await createSshTransport('u@box', processMock('{"connectedDaemon":"unreachable"}')).probe()).toBeNull()
  })

  it('handles partial ready markers, queued probe aborts, and terminal bootstrap abort errors', async () => {
    let readyCalls = 0
    const partial = relayRunner({
      status: result('', 1),
      ready: () => ++readyCalls === 1
        ? result('DSHCTX_READY:incomplete')
        : result('DSHCTX_READY:' + Buffer.from('{"hostname":"ready-host"}').toString('base64') + ':END\n'),
    })
    const relayPartial = createPaseoRelayTransport(relayEndpoint, partial)
    expect(await relayPartial.probe()).toEqual({ hostname: 'ready-host' })
    await relayPartial.dispose?.()

    let finishCreate: (output: CommandResult) => void = () => undefined
    const opened = new Promise<CommandResult>(resolve => { finishCreate = resolve })
    const queued = relayRunner({ status: result('', 1), create: opened })
    const relayQueued = createPaseoRelayTransport(relayEndpoint, queued)
    const first = relayQueued.listFiles()
    await Promise.resolve()
    const queuedController = new AbortController()
    const second = relayQueued.probe(queuedController.signal)
    await new Promise(resolve => setTimeout(resolve, 0))
    queuedController.abort()
    finishCreate(result(JSON.stringify({ id: shellId })))
    expect(await second).toBeNull()
    expect(await first).toEqual([])
    await relayQueued.dispose?.()

    const abortController = new AbortController()
    const aborting = relayRunner({
      status: result('', 1),
      ready: () => {
        setTimeout(() => { abortController.abort() }, 10)
        return result('waiting')
      },
    })
    const relayAbort = createPaseoRelayTransport(relayEndpoint, aborting)
    expect(await relayAbort.probe(abortController.signal)).toBeNull()
    await relayAbort.dispose?.()
  })
})

describe('remote transport routing and commands', () => {
  it('prefers Relay probe, falls back to SSH, and routes hybrid file operations over SSH', async () => {
    const runner = processMock('{"serverId":"relay"}')
      .mockResolvedValueOnce(result('{"serverId":"relay"}'))
      .mockResolvedValueOnce(result('{"connectedDaemon":"unreachable"}'))
      .mockResolvedValueOnce(result('{"serverId":"ssh"}'))
      .mockResolvedValueOnce(result(listing([])))
      .mockResolvedValueOnce(result(chunk(1, 'x')))
    const spec: RemotePaseoSpec = { id: 'box', label: 'Box', source: 'configured', endpoint: relayEndpoint, transport: 'relay' }
    expect(createRemoteTransport(spec, runner).kind).toBe('relay')
    expect(createRemoteTransport({ ...spec, transport: 'ssh', endpoint: 'u@box' }, runner).kind).toBe('ssh')
    const hybrid = createRemoteTransport({ ...spec, sshTarget: 'u@box' }, runner)
    expect(await hybrid.probe()).toEqual({ serverId: 'relay' })
    expect(await hybrid.probe()).toEqual({ serverId: 'ssh' })
    expect(await hybrid.listFiles()).toEqual([])
    expect(await hybrid.readChunk(sample, 0, 1)).toEqual({ data: Buffer.from('x'), size: 1, eof: true })
    expect(runner.mock.calls.map(([command]) => command)).toEqual(['paseo', 'paseo', 'ssh', 'ssh', 'ssh'])

    const hybridTimeout = processMock('', 1)
      .mockResolvedValueOnce(result('', 1))
      .mockResolvedValueOnce(result('{"serverId":"ssh-fallback"}'))
    const hybridTransport = createRemoteTransport({ ...spec, sshTarget: 'u@box' }, hybridTimeout)
    expect(await hybridTransport.probe()).toEqual({ serverId: 'ssh-fallback' })
    expect(hybridTimeout.mock.calls.map(([command]) => command)).toEqual(['paseo', 'ssh'])
  })

  it('cancels an in-flight hybrid Relay probe on disposal without starting a fallback', async () => {
    const runner = vi.fn<CommandRunner>().mockImplementation((_command, _args, options) =>
      new Promise(resolve => options?.signal?.addEventListener('abort', () => { resolve(result('', 1)) }, { once: true })))
    const transport = createRemoteTransport({
      id: 'box', label: 'Box', source: 'configured', endpoint: relayEndpoint, transport: 'relay', sshTarget: 'u@box',
    }, runner)
    const probe = transport.probe()
    expect(runner).toHaveBeenCalledTimes(1)
    await transport.dispose?.()
    expect(await probe).toBeNull()
    expect(await transport.probe()).toBeNull()
    expect(runner).toHaveBeenCalledTimes(1)
  })

  it('reports stdout, stderr and normal exit codes and bounds subprocess failures', async () => {
    const node = process.execPath
    expect(await runCommand(node, ['-e', 'process.stdout.write("ok"); process.stderr.write("info")'])).toEqual({
      stdout: Buffer.from('ok'), stderr: 'info', code: 0,
    })
    expect(await runCommand(node, ['-e', 'process.exit(4)'], { timeoutMs: 5_000 })).toEqual({ stdout: empty, stderr: '', code: 4 })
    await expect(runCommand(node, ['-e', 'setInterval(() => {}, 100)'], { timeoutMs: 10 })).rejects.toThrow('failed to complete')
    const controller = new AbortController()
    const pending = runCommand(node, ['-e', 'setInterval(() => {}, 100)'], { signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toThrow('failed to complete')
  })

  it.runIf(process.platform !== 'win32')('executes the generated commands through a local shell and a canonical PTY', async () => {
    await mkdir('.tmp', { recursive: true })
    const folder = await mkdtemp(join(process.cwd(), '.tmp', "remote-home's-"))
    const inaccessible = join(folder, '.paseo/agents/unreadable')
    try {
      const absolute = join(folder, '.paseo/agents/group/agent.json')
      const relPath = 'paseo/agents/group/agent.json'
      const codexRel = 'codex/archived_sessions/legacy.jsonl'
      const lateCodex = 'codex/archived_sessions/late-meta.jsonl'
      const metadata = '{"type":"session_meta","payload":{"id":"other-id"}}\n'
      const files = [
        [absolute, '123456'],
        [join(folder, '.paseo/server-id'), 'srv_script\n'],
        [join(folder, '.paseo/agents/group/config.json'), 'excluded'],
        [join(folder, '.' + codexRel), metadata],
        [join(folder, '.' + lateCodex), ' '.repeat(256 * 1024) + '\n' + metadata],
      ]
      for (const [filename, content] of files) {
        await mkdir(dirname(filename), { recursive: true })
        await writeFile(filename, content)
      }
      const fakeAgent = join(folder, '.paseo/agents/group/link.json')
      await symlink(join(folder, '.paseo/agents/group/config.json'), fakeAgent)
      await symlink(join(folder, '.paseo/agents/group'), join(folder, '.paseo/agents/symlink'))
      await link(join(folder, '.paseo/agents/group/config.json'), join(folder, '.paseo/agents/group/hardlink.json'))
      const oversized = join(folder, '.paseo/agents/group/oversized.json')
      await writeFile(oversized, '')
      await truncate(oversized, ALLOWED_MAX_FILE_BYTES + 1)
      if (process.getuid?.() !== 0) {
        await mkdir(inaccessible)
        await writeFile(join(inaccessible, 'agent.json'), 'unreadable')
        await chmod(inaccessible, 0o000)
      }
      const runner = vi.fn<CommandRunner>().mockImplementation((_command, args, options) =>
        runCommand('env', ['HOME=' + folder, 'sh', '-c', args.at(-1) ?? ''], options))
      const ssh = createSshTransport('test@localhost', runner)
      expect(await ssh.probe()).toEqual({ homeDir: folder, hostname: hostname(), serverId: 'srv_script' })
      expect(await ssh.listFiles()).toEqual([
        expect.objectContaining({ relPath: lateCodex }),
        expect.objectContaining({ relPath: codexRel, absPath: join(folder, '.' + codexRel) }),
        expect.objectContaining({ relPath, absPath: absolute, size: 6 }),
      ])
      expect((await ssh.listFiles({ sessionIds: new Set(['other-id']) }))?.map(entry => entry.relPath)).toEqual([codexRel])
      expect(await ssh.readChunk({ relPath, absPath: absolute }, 4, 3)).toEqual({ data: Buffer.from('56'), size: 6, eof: true })
      expect(await ssh.readChunk({ relPath: 'paseo/agents/group/link.json', absPath: fakeAgent }, 0, 2)).toBeNull()
      expect(await ssh.readChunk({
        relPath: 'paseo/agents/symlink/agent.json',
        absPath: join(folder, '.paseo/agents/symlink/agent.json'),
      }, 0, 2)).toBeNull()
      expect(await ssh.readChunk({ relPath: 'paseo/agents/group/oversized.json', absPath: oversized }, 0, 2)).toBeNull()
      expect(await ssh.readChunk({
        relPath: 'paseo/agents/group/hardlink.json', absPath: join(folder, '.paseo/agents/group/hardlink.json'),
      }, 0, 2)).toBeNull()

      const moreNames = Array.from({ length: 200 }, (_, index) => 'other-' + 'a'.repeat(100) + String(index).padStart(3, '0') + '.json')
      await Promise.all(moreNames.map(name => writeFile(join(folder, '.paseo/agents/group', name), '')))
      const wireLimit = 56 * 1024
      const binary = randomBytes(wireLimit + 1)
      await writeFile(absolute, binary)

      let screen = ''
      let child: ReturnType<typeof spawn> | null = null
      const terminal = vi.fn<CommandRunner>().mockImplementation((_command, args) => {
        if (args[3] === 'create') {
          screen = ''
          child = spawn('env', ['HOME=' + folder, 'python3', '-u', '-c', canonicalPtyDriver], { stdio: ['pipe', 'pipe', 'pipe'] })
          child.stdout?.on('data', (chunkData: Buffer) => {
            screen += chunkData.toString()
            const cleared = screen.lastIndexOf('\x1b[3J\x1b[2J\x1b[H')
            if (cleared >= 0) screen = screen.slice(cleared + 11)
          })
          return Promise.resolve(result(JSON.stringify({ id: shellId })))
        }
        if (args[3] === 'send-keys') {
          const text = args[4] === '-l' ? args[6] : '\n'
          expect(Buffer.byteLength(text)).toBeLessThanOrEqual(768)
          child?.stdin?.write(text)
          return Promise.resolve(result())
        }
        if (args[3] === 'capture') {
          const lines = screen.split('\n').flatMap(line => line.match(/.{1,80}/gu) ?? [''])
          return Promise.resolve(result(lines.slice(-1024).map(line => line.padEnd(80)).join('\r\n')))
        }
        if (args[3] === 'kill') {
          child?.stdin?.end()
          child?.kill('SIGTERM')
          child = null
          return Promise.resolve(result())
        }
        return Promise.resolve(result())
      })
      const relay = createPaseoRelayTransport(relayEndpoint, terminal)
      try {
        const binaryChunk = await relay.readChunk({ relPath, absPath: absolute }, 0, wireLimit + 1)
        expect(binaryChunk).not.toBeNull()
        expect(binaryChunk?.size).toBe(wireLimit + 1)
        expect(binaryChunk?.eof).toBe(false)
        expect(binaryChunk!.data.length).toBeGreaterThan(0)
        expect(binaryChunk!.data.length).toBeLessThanOrEqual(wireLimit)
        expect(binaryChunk!.data.equals(binary.subarray(0, binaryChunk!.data.length))).toBe(true)

        const repeated = Buffer.from('{"type":"event","text":"compressible-jsonl"}\n'.repeat(3000))
        await writeFile(absolute, repeated)
        const textChunk = await relay.readChunk({ relPath, absPath: absolute }, 0, repeated.length)
        expect(textChunk).toEqual({ data: repeated, size: repeated.length, eof: true })

        expect(await relay.readChunk({ relPath: 'paseo/agents/group/missing.json', absPath: join(folder, '.paseo/agents/group/missing.json') }, 0, 8)).toBeNull()
        expect((await relay.listFiles())?.map(entry => entry.relPath)).toEqual([
          lateCodex, codexRel, relPath, ...moreNames.map(name => 'paseo/agents/group/' + name),
        ])
        expect(relayActions(terminal).filter(action => action === 'terminal create')).toHaveLength(1)
        expect(relayActions(terminal).filter(action => action === 'terminal capture').length).toBeGreaterThan(4)
      } finally {
        await relay.dispose?.()
      }
    } finally {
      await chmod(inaccessible, 0o700).catch(() => undefined)
      await rm(folder, { recursive: true, force: true })
    }
  })
})
