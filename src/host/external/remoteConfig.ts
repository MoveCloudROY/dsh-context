import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { asPlainObject, stringOf } from '../../shared/decode'
import { isRemoteEndpointArgument, parseCliJson, parseSshTarget, runCommand } from './remoteTransport'
import type { CommandRunner, RemotePaseoSpec, RemoteTransportKind } from './remoteTypes'

const MAX_REMOTES = 16

export function sanitizeHostId(raw: string): string | undefined {
  return stringOf(raw.replace(/[^a-zA-Z0-9_-]/gu, '').replace(/^[_-]+/u, '').slice(0, 32))
}

export function fallbackHostId(endpoint: string): string {
  return 'r_' + createHash('sha256').update(endpoint).digest('hex').slice(0, 12)
}

function relayUrl(endpoint: string): URL | null {
  if (!/^(?:https?|paseo|wss?):\/\//iu.test(endpoint) || endpoint.includes('\\')) return null
  try {
    const url = new URL(endpoint)
    if (url.hostname === '' || url.hostname.startsWith('-')) return null
    url.hostname = url.hostname.toLowerCase()
    return url
  } catch {
    return null
  }
}

function relayAddress(endpoint: string): string | undefined {
  const match = /^(\[[a-fA-F0-9:.]+\]|[a-zA-Z0-9][a-zA-Z0-9._-]*):(\d+)$/u.exec(endpoint)
  if (!match) return
  const [, host, digits] = match
  if (host.startsWith('[') && isIP(host.slice(1, -1)) !== 6) return
  const port = Number(digits)
  if (port >= 1 && port <= 65_535) return `${host.toLowerCase()}:${port}`
}

export function redactRemoteEndpoint(endpoint: string): string {
  const clean = endpoint.split(/[?#]/u, 1)[0]
  if (!isRemoteEndpointArgument(clean)) return 'Remote host'
  const url = relayUrl(clean)
  if (url !== null) return `${url.protocol}//${url.host}${url.pathname}`
  const address = relayAddress(clean)
  if (address !== undefined) return address
  const ssh = parseSshTarget(clean)
  if (ssh === null) return 'Remote host'
  const host = ssh.target.slice(ssh.target.lastIndexOf('@') + 1)
  const display = host.includes(':') ? `[${host}]` : host
  if (!/^ssh:\/\//iu.test(clean)) return display
  return `ssh://${display}${ssh.port === undefined ? '' : `:${ssh.port}`}`
}

function canonicalSsh(ssh: NonNullable<ReturnType<typeof parseSshTarget>>): string {
  const separator = ssh.target.indexOf('@') + 1
  const host = ssh.target.slice(separator).toLowerCase()
  const address = host.includes(':') ? `[${host}]` : host
  const port = ssh.port ?? 22
  return `ssh://${ssh.target.slice(0, separator)}${address}:${port}`
}

function classify(endpoint: string): { transport: RemoteTransportKind; canonical: string } | null {
  if (!isRemoteEndpointArgument(endpoint)) return null
  if (/^ssh:\/\//iu.test(endpoint) || (!endpoint.includes('://') && endpoint.includes('@'))) {
    const ssh = parseSshTarget(endpoint)
    return ssh === null ? null : { transport: 'ssh', canonical: canonicalSsh(ssh) }
  }
  const url = relayUrl(endpoint)
  if (url !== null) {
    if (url.pathname === '') url.pathname = '/'
    return { transport: 'relay', canonical: url.href }
  }
  const canonical = relayAddress(endpoint)
  return canonical === undefined ? null : { transport: 'relay', canonical }
}

function appendSpec(
  specs: RemotePaseoSpec[], seen: Set<string>, endpoint: string, source: RemotePaseoSpec['source'],
  label?: string, sshTarget?: string, serverId?: string,
): void {
  const connection = classify(endpoint)
  if (connection === null || seen.has(connection.canonical)) return
  const { transport, canonical } = connection
  if (sshTarget !== undefined && (transport !== 'relay' || parseSshTarget(sshTarget) === null)) return
  seen.add(canonical)
  const display = stringOf((label ?? '').replace(/\p{Cc}/gu, '').trim())
  const fallback = fallbackHostId(canonical)
  let id = sanitizeHostId(serverId ?? display ?? '') ?? fallback
  if (id === 'all' || id === 'local') id = fallback
  for (let attempt = 1; specs.some(spec => spec.id === id); attempt++) {
    id = attempt === 1 ? fallback : fallbackHostId(`${canonical}\0${attempt}`)
  }
  specs.push({
    id,
    label: display ?? redactRemoteEndpoint(endpoint),
    endpoint,
    transport,
    source,
    ...(sshTarget === undefined ? {} : { sshTarget }),
  })
}

function configuredSpecs(raw: string, specs: RemotePaseoSpec[], seen: Set<string>): void {
  for (const line of raw.split(/\r?\n/u)) {
    if (line.trimStart().startsWith('#')) continue
    for (const part of line.split(',')) {
      const item = part.trim()
      if (item === '' || item.startsWith('#')) continue
      const pieces = item.split('|')
      if (pieces.length > 2) continue
      const left = pieces[0]
      const ssh = pieces.length === 2 ? pieces[1].trim() : undefined
      const equal = /^[^=/?#@:\\|]+=/u.exec(left)?.[0].length
      const label = equal === undefined ? undefined : left.slice(0, equal - 1)
      const endpoint = equal === undefined ? left.trim() : left.slice(equal).trim()
      appendSpec(specs, seen, endpoint, 'configured', label, ssh)
      if (specs.length === MAX_REMOTES) return
    }
  }
}

export function parseRemotePaseoConfig(raw: string): RemotePaseoSpec[] {
  const specs: RemotePaseoSpec[] = []
  configuredSpecs(raw, specs, new Set())
  return specs
}

async function addSavedHosts(
  specs: RemotePaseoSpec[], seen: Set<string>, runner: CommandRunner, signal: AbortSignal | undefined,
): Promise<void> {
  try {
    signal?.throwIfAborted()
    const result = await runner('paseo', ['host', 'ls', '--json'], {
      timeoutMs: 8_000,
      ...(signal === undefined ? {} : { signal }),
    })
    if (result.code !== 0 || signal?.aborted) return
    const payload: unknown = parseCliJson(result.stdout)
    const rows: unknown = Array.isArray(payload) ? payload : asPlainObject(payload)?.hosts
    if (!Array.isArray(rows)) return
    for (const value of rows as unknown[]) {
      const row = asPlainObject(value)
      if (row === null || row.enabled === false) continue
      const endpoint = stringOf(row.connection) ?? stringOf(row.endpoint) ?? stringOf(row.url)
      if (endpoint === undefined) continue
      appendSpec(specs, seen, endpoint, 'saved', stringOf(row.label), undefined, stringOf(row.serverId))
      if (specs.length === MAX_REMOTES) return
    }
  } catch {
    return
  }
}

export async function discoverSavedPaseoHosts(runner: CommandRunner = runCommand, signal?: AbortSignal): Promise<RemotePaseoSpec[]> {
  const specs: RemotePaseoSpec[] = []
  await addSavedHosts(specs, new Set(), runner, signal)
  return specs
}

export async function resolveRemotePaseoSpecs(
  rawConfigured: string, includeSaved: boolean, runner: CommandRunner = runCommand, signal?: AbortSignal,
): Promise<RemotePaseoSpec[]> {
  const specs: RemotePaseoSpec[] = []
  const seen = new Set<string>()
  configuredSpecs(rawConfigured, specs, seen)
  if (includeSaved && specs.length < MAX_REMOTES) await addSavedHosts(specs, seen, runner, signal)
  return specs
}
