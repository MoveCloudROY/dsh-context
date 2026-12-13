import { Buffer } from 'node:buffer'
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  type KeyObject,
} from 'node:crypto'
import { clearInterval, clearTimeout, setInterval, setTimeout } from 'node:timers'
import { asPlainObject, stringOf } from '../../shared/decode'
import type { RemoteDaemonInfo } from './remoteTypes'

const NOISE_PROTOCOL = Buffer.from('Noise_NK_25519_ChaChaPoly_SHA256')
const NOISE_PROLOGUE = Buffer.from('paseo-relay-e2ee/1')
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')
const EMPTY = Buffer.alloc(0)
const MAX_NONCE = (1n << 64n) - 1n
const TAG_BYTES = 16
const HEADER_BYTES = 6
const MAX_NOISE_MESSAGE = 65_535
const MAX_CHUNK_DATA = MAX_NOISE_MESSAGE - TAG_BYTES - HEADER_BYTES
const KIND_TEXT = 0x00
const KIND_BINARY = 0x01
const FLAG_FIRST = 0x01
const FLAG_FINAL = 0x02
const PARAMS_VERSION = 0x01
const FLAG_BINARY_CIPHERTEXT = 0x01
const CLOSE_HANDSHAKE_FAILED = 4002
const CLOSE_RECORD_FAILED = 4003
const HANDSHAKE_TIMEOUT_MS = 15_000
const HANDSHAKE_RETRY_MS = 1_500
const RPC_TIMEOUT_MS = 15_000
const KILL_TIMEOUT_MS = 3_000
const MAX_STREAM_BYTES = 16 * 1024 * 1024
const MAX_RECORD_BYTES = MAX_STREAM_BYTES + 256 * 1024
const UNSAFE_ENDPOINT = /[\s\p{Cc}]/u

export interface SocketMessageEvent {
  data: unknown
}

export interface SocketCloseEvent {
  code?: number
  reason?: string
}

export interface SocketLike {
  binaryType: string
  readyState: number
  send(data: string | ArrayBuffer | Uint8Array): void
  close(code?: number, reason?: string): void
  onopen: ((event: unknown) => void) | null
  onmessage: ((event: SocketMessageEvent) => void) | null
  onerror: ((event: unknown) => void) | null
  onclose: ((event: SocketCloseEvent) => void) | null
}

export type SocketFactory = (url: string) => SocketLike

export type ParsedSocketEndpoint =
  | {
    mode: 'relay'
    wsUrl: string
    serverId: string
    daemonPublicKey: Buffer
    minimumProtected: boolean
  }
  | {
    mode: 'direct'
    wsUrl: string
  }

export type SocketConnectResult =
  | { status: 'connected'; info: RemoteDaemonInfo }
  | { status: 'legacy' | 'fallback' | 'offline' }

export interface PaseoSocketOptions {
  webSocketFactory?: SocketFactory
  handshakeTimeoutMs?: number
  handshakeRetryMs?: number
  rpcTimeoutMs?: number
  killTimeoutMs?: number
}

export interface PaseoTerminalOptions {
  cwd: string
  name: string
  command?: string
  args?: readonly string[]
}

export interface PaseoSocketSession {
  connect(signal?: AbortSignal): Promise<SocketConnectResult>
  openTerminal(options: PaseoTerminalOptions, signal?: AbortSignal): Promise<string | null>
  sendTerminalAndWait<T>(
    input: readonly string[],
    match: (latest: string, all: () => string) => T | null,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T | null>
  close(): Promise<void>
}

export type PaseoSocketFactory = (endpoint: string) => PaseoSocketSession | null

function normalizeHostPort(raw: string): { hostPort: string; port: number } | null {
  const value = raw.trim()
  if (value === '' || UNSAFE_ENDPOINT.test(value)) return null
  const bracket = /^\[([^\]]+)\]:(\d{1,5})$/u.exec(value)
  const plain = bracket === null ? /^([^/:[\]]+):(\d{1,5})$/u.exec(value) : null
  const match = bracket ?? plain
  if (match === null) return null
  const [, host, portText] = match
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null
  return { hostPort: bracket !== null ? `[${host}]:${port}` : `${host}:${port}`, port }
}

function decodePublicKey32(base64: string): Buffer | null {
  if (base64.length === 0 || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+=*$/u.test(base64)) return null
  const bytes = Buffer.from(base64, 'base64')
  return bytes.length === 32 && bytes.toString('base64') === base64 ? bytes : null
}

function buildRelayEndpoint(
  serverId: string,
  keyB64: string,
  relayHostPort: string,
  useTls: boolean | undefined,
  minimumProtected: boolean,
): ParsedSocketEndpoint | null {
  const normalized = normalizeHostPort(relayHostPort)
  const daemonPublicKey = decodePublicKey32(keyB64)
  if (normalized === null || daemonPublicKey === null || serverId === '' || serverId.includes('/')) return null
  const tls = useTls ?? normalized.port === 443
  const wsUrl = `${tls ? 'wss' : 'ws'}://${normalized.hostPort}/ws?serverId=${encodeURIComponent(serverId)}&role=client&v=2`
  return { mode: 'relay', wsUrl, serverId, daemonPublicKey, minimumProtected }
}

export function parsePaseoSocketEndpoint(raw: string): ParsedSocketEndpoint | null {
  const trimmed = raw.trim()
  if (trimmed === '' || UNSAFE_ENDPOINT.test(trimmed)) return null
  const offerIndex = trimmed.indexOf('#offer=')
  if (offerIndex >= 0) {
    const encoded = trimmed.slice(offerIndex + 7)
    if (encoded === '') return null
    try {
      const parsed = asPlainObject(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')))
      const relay = asPlainObject(parsed?.relay)
      const serverId = stringOf(parsed?.serverId)
      const key = stringOf(parsed?.daemonPublicKeyB64)
      const endpoint = stringOf(relay?.endpoint)
      const useTls = typeof relay?.useTls === 'boolean' ? relay.useTls : undefined
      const security = parsed?.minimumSecurityMode
      if (parsed?.v !== 2 || serverId === undefined || key === undefined || endpoint === undefined) return null
      if (security !== undefined && security !== 'protected') return null
      return buildRelayEndpoint(serverId, key, endpoint, useTls, security === 'protected')
    } catch {
      return null
    }
  }
  const connectIndex = trimmed.indexOf('#connect=')
  const maybeRelay = connectIndex >= 0 ? (() => {
    try {
      return decodeURIComponent(trimmed.slice(connectIndex + 9))
    } catch {
      return ''
    }
  })() : trimmed
  if (/^relay:\/\//iu.test(maybeRelay)) {
    try {
      const url = new URL(maybeRelay)
      if (url.hostname === '' || url.port === '' || url.username !== '' || url.password !== '') return null
      if (url.searchParams.get('password')) return null
      const security = url.searchParams.get('security')
      if (security !== null && security !== 'protected') return null
      const serverId = decodeURIComponent(url.pathname.slice(1))
      const key = url.searchParams.get('key') ?? ''
      const ssl = url.searchParams.get('ssl')
      return buildRelayEndpoint(serverId, key, url.host, ssl === null ? undefined : ssl === 'true', security === 'protected')
    } catch {
      return null
    }
  }
  if (/^wss?:\/\//iu.test(trimmed)) {
    try {
      const url = new URL(trimmed)
      if (url.hostname === '' || url.username !== '' || url.password !== '') return null
      if (url.pathname === '' || url.pathname === '/') url.pathname = '/ws'
      return { mode: 'direct', wsUrl: url.toString() }
    } catch {
      return null
    }
  }
  const direct = normalizeHostPort(trimmed)
  if (direct !== null) return { mode: 'direct', wsUrl: `ws://${direct.hostPort}/ws` }
  return null
}

function rawToPublicKey(raw: Buffer): KeyObject {
  return createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' })
}

function publicKeyToRaw(key: KeyObject): Buffer {
  return key.export({ format: 'der', type: 'spki' }).subarray(X25519_SPKI_PREFIX.length)
}

function sha256(data: Buffer): Buffer {
  return createHash('sha256').update(data).digest()
}

function hmacSha256(key: Buffer, data: Buffer): Buffer {
  return createHmac('sha256', key).update(data).digest()
}

function hkdf2(chainingKey: Buffer, ikm: Buffer): [Buffer, Buffer] {
  const temp = hmacSha256(chainingKey, ikm)
  const out1 = hmacSha256(temp, Buffer.from([0x01]))
  const out2 = hmacSha256(temp, Buffer.concat([out1, Buffer.from([0x02])]))
  temp.fill(0)
  return [out1, out2]
}

function encodeNonce(n: bigint): Buffer {
  const nonce = Buffer.alloc(12)
  nonce.writeBigUInt64LE(n, 4)
  return nonce
}

export class NoiseCipherState {
  #key: Buffer | null
  #nonce: bigint

  constructor(key: Buffer | null = null, nonce = 0n) {
    this.#key = key
    this.#nonce = nonce
  }

  encrypt(ad: Buffer, plaintext: Buffer): Buffer {
    if (this.#nonce === MAX_NONCE) throw new Error('Nonce exhausted')
    if (this.#key === null) return Buffer.from(plaintext)
    const nonce = encodeNonce(this.#nonce)
    this.#nonce += 1n
    const cipher = createCipheriv('chacha20-poly1305', this.#key, nonce, { authTagLength: TAG_BYTES })
    if (ad.length > 0) cipher.setAAD(ad)
    const body = Buffer.concat([cipher.update(plaintext), cipher.final()])
    return Buffer.concat([body, cipher.getAuthTag()])
  }

  decrypt(ad: Buffer, ciphertext: Buffer): Buffer {
    if (this.#nonce === MAX_NONCE) throw new Error('Nonce exhausted')
    if (this.#key === null) return Buffer.from(ciphertext)
    if (ciphertext.length < TAG_BYTES) throw new Error('Ciphertext too short')
    const decipher = createDecipheriv('chacha20-poly1305', this.#key, encodeNonce(this.#nonce), { authTagLength: TAG_BYTES })
    if (ad.length > 0) decipher.setAAD(ad)
    decipher.setAuthTag(ciphertext.subarray(ciphertext.length - TAG_BYTES))
    const plaintext = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - TAG_BYTES)), decipher.final()])
    this.#nonce += 1n
    return plaintext
  }

  clear(): void {
    this.#key?.fill(0)
    this.#key = null
    this.#nonce = MAX_NONCE
  }
}

export function createNoiseClient(remoteStatic: Buffer, ephemeral = generateKeyPairSync('x25519')): {
  msg1: Buffer
  finish(msg2: Buffer): { send: NoiseCipherState; receive: NoiseCipherState; binaryCiphertext: boolean }
} {
  if (remoteStatic.length !== 32) throw new Error('Invalid remote static key')
  let h: Buffer = Buffer.from(NOISE_PROTOCOL)
  let ck: Buffer = Buffer.from(NOISE_PROTOCOL)
  let cipher = new NoiseCipherState()
  const mixHash = (data: Buffer) => { h = sha256(Buffer.concat([h, data])) }
  const mixKey = (ikm: Buffer) => {
    const [nextCk, key] = hkdf2(ck, ikm)
    ck.fill(0)
    ck = nextCk
    cipher.clear()
    cipher = new NoiseCipherState(key)
  }
  const dh = (peer: Buffer) => {
    const shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: rawToPublicKey(peer) })
    mixKey(shared)
    shared.fill(0)
  }

  mixHash(NOISE_PROLOGUE)
  mixHash(remoteStatic)
  const ePub = publicKeyToRaw(ephemeral.publicKey)
  mixHash(ePub)
  dh(remoteStatic)
  const ct1 = cipher.encrypt(h, Buffer.from([PARAMS_VERSION, FLAG_BINARY_CIPHERTEXT]))
  mixHash(ct1)
  const msg1 = Buffer.concat([ePub, ct1])

  return {
    msg1,
    finish(msg2: Buffer) {
      try {
        if (msg2.length < 32 + TAG_BYTES || msg2.length > MAX_NOISE_MESSAGE) throw new Error('Invalid Noise response')
        const re = msg2.subarray(0, 32)
        mixHash(re)
        dh(re)
        const ct2 = msg2.subarray(32)
        const params = cipher.decrypt(h, ct2)
        mixHash(ct2)
        if (params.length !== 2 || params[0] !== PARAMS_VERSION || (params[1] & ~FLAG_BINARY_CIPHERTEXT) !== 0) {
          throw new Error('Invalid protected handshake parameters')
        }
        const [sendKey, receiveKey] = hkdf2(ck, EMPTY)
        return {
          send: new NoiseCipherState(sendKey),
          receive: new NoiseCipherState(receiveKey),
          binaryCiphertext: (params[1] & FLAG_BINARY_CIPHERTEXT) !== 0,
        }
      } finally {
        ck.fill(0)
        cipher.clear()
      }
    },
  }
}

export function encodeProtectedRecord(kind: 'text' | 'binary', data: Buffer, sender: NoiseCipherState): Buffer {
  const chunks = Math.max(1, Math.ceil(data.length / MAX_CHUNK_DATA))
  const parts: Buffer[] = []
  for (let index = 0; index < chunks; index++) {
    const start = index * MAX_CHUNK_DATA
    const slice = data.subarray(start, Math.min(data.length, start + MAX_CHUNK_DATA))
    const plaintext = Buffer.alloc(HEADER_BYTES + slice.length)
    plaintext[0] = kind === 'text' ? KIND_TEXT : KIND_BINARY
    plaintext[1] = (index === 0 ? FLAG_FIRST : 0) | (index === chunks - 1 ? FLAG_FINAL : 0)
    plaintext.writeUInt32BE(data.length, 2)
    slice.copy(plaintext, HEADER_BYTES)
    const ciphertext = sender.encrypt(EMPTY, plaintext)
    const prefix = Buffer.alloc(2)
    prefix.writeUInt16BE(ciphertext.length, 0)
    parts.push(prefix, ciphertext)
  }
  return Buffer.concat(parts)
}

export function decodeProtectedRecord(record: Buffer, receiver: NoiseCipherState): { kind: 'text' | 'binary'; data: Buffer } {
  let offset = 0
  let kindByte = -1
  let totalLength = 0
  let expectedChunks = 0
  let chunkIndex = 0
  let written = 0
  let assembled: Buffer | null = null

  while (offset < record.length) {
    if (assembled !== null && chunkIndex >= expectedChunks) throw new Error('Unexpected trailing chunk')
    if (record.length - offset < 2) throw new Error('Truncated record header')
    const ciphertextLength = record.readUInt16BE(offset)
    const start = offset + 2
    if (ciphertextLength < TAG_BYTES + HEADER_BYTES || ciphertextLength > MAX_NOISE_MESSAGE || record.length - start < ciphertextLength) {
      throw new Error('Invalid protected chunk length')
    }
    const plaintext = receiver.decrypt(EMPTY, record.subarray(start, start + ciphertextLength))
    offset = start + ciphertextLength
    const kind = plaintext[0]
    const flags = plaintext[1]
    const declaredTotal = plaintext.readUInt32BE(2)
    const body = plaintext.subarray(HEADER_BYTES)
    if ((kind !== KIND_TEXT && kind !== KIND_BINARY) || (flags & ~(FLAG_FIRST | FLAG_FINAL)) !== 0) {
      throw new Error('Invalid protected chunk header')
    }
    if (assembled === null) {
      if ((flags & FLAG_FIRST) === 0 || declaredTotal > record.length) throw new Error('Invalid first chunk')
      kindByte = kind
      totalLength = declaredTotal
      expectedChunks = Math.max(1, Math.ceil(totalLength / MAX_CHUNK_DATA))
      assembled = Buffer.allocUnsafe(totalLength)
    } else if ((flags & FLAG_FIRST) !== 0 || kind !== kindByte || declaredTotal !== totalLength) {
      throw new Error('Inconsistent continuation chunk')
    }
    const isFinal = chunkIndex === expectedChunks - 1
    if (((flags & FLAG_FINAL) !== 0) !== isFinal) throw new Error('Invalid final chunk flag')
    const expectedBody = isFinal ? totalLength - written : MAX_CHUNK_DATA
    if (body.length !== expectedBody) throw new Error('Unexpected chunk payload length')
    body.copy(assembled, written)
    written += body.length
    chunkIndex += 1
  }
  if (assembled === null || chunkIndex !== expectedChunks || written !== totalLength) {
    throw new Error('Incomplete protected record')
  }
  return { kind: kindByte === KIND_TEXT ? 'text' : 'binary', data: assembled }
}

function payloadToBuffer(data: unknown): Buffer | null {
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  return null
}

function daemonInfoFromServerInfo(payload: Record<string, unknown>): RemoteDaemonInfo {
  const serverId = stringOf(payload.serverId)
  const hostname = stringOf(payload.hostname)
  const homeDir = stringOf(payload.homeDir) ?? stringOf(payload.home)
  const version = stringOf(payload.daemonVersion) ?? stringOf(payload.version)
  return {
    ...(serverId === undefined ? {} : { serverId }),
    ...(hostname === undefined ? {} : { hostname }),
    ...(homeDir === undefined ? {} : { homeDir }),
    ...(version === undefined ? {} : { version }),
  }
}

export function createPaseoSocketSession(endpoint: string, options: PaseoSocketOptions = {}): PaseoSocketSession | null {
  const parsed = parsePaseoSocketEndpoint(endpoint)
  if (parsed === null) return null
  const factory: SocketFactory | null = options.webSocketFactory
    ?? (typeof WebSocket === 'function' ? url => new WebSocket(url) as unknown as SocketLike : null)
  if (factory === null) return null

  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS
  const handshakeRetryMs = options.handshakeRetryMs ?? HANDSHAKE_RETRY_MS
  const rpcTimeoutMs = options.rpcTimeoutMs ?? RPC_TIMEOUT_MS
  const killTimeoutMs = options.killTimeoutMs ?? KILL_TIMEOUT_MS

  let socket: SocketLike | null = null
  let sendCipher: NoiseCipherState | null = null
  let receiveCipher: NoiseCipherState | null = null
  let opened = false
  let closed = false
  let terminalId: string | null = null
  let terminalSlot: number | null = null

  const rpcWaiters = new Map<string, { responseType: string; settle: (payload: Record<string, unknown> | null) => void }>()
  let cancelConnect: (() => void) | null = null
  let streamWaiter: {
    chunks: string[]
    bytes: number
    decoder: TextDecoder
    match: (latest: string, all: () => string) => unknown
    settle: (value: unknown) => void
  } | null = null

  const failPending = () => {
    const cancel = cancelConnect
    cancelConnect = null
    cancel?.()
    for (const waiter of rpcWaiters.values()) waiter.settle(null)
    rpcWaiters.clear()
    if (streamWaiter !== null) {
      const active = streamWaiter
      streamWaiter = null
      active.chunks.length = 0
      active.settle(null)
    }
  }

  const tearDown = (code = 1000, reason = 'Normal closure') => {
    if (closed) return
    closed = true
    const current = socket
    socket = null
    sendCipher?.clear()
    receiveCipher?.clear()
    sendCipher = null
    receiveCipher = null
    terminalId = null
    terminalSlot = null
    failPending()
    if (current !== null) {
      current.onopen = null
      current.onmessage = null
      current.onerror = null
      current.onclose = null
      try {
        current.close(code, reason)
      } catch {}
    }
  }

  const sendText = (target: SocketLike, value: unknown): boolean => {
    const json = JSON.stringify(value)
    try {
      if (sendCipher !== null) {
        target.send(encodeProtectedRecord('text', Buffer.from(json), sendCipher).toString('base64'))
      } else {
        target.send(json)
      }
      return true
    } catch {
      tearDown(CLOSE_RECORD_FAILED, 'Send failed')
      return false
    }
  }

  const handleBinaryPayload = (bytes: Buffer) => {
    if (streamWaiter === null || terminalSlot === null || bytes.length < 2) return
    const opcode = bytes[0]
    if ((opcode !== 0x01 && opcode !== 0x05) || bytes[1] !== terminalSlot) return
    const body = bytes.subarray(2)
    streamWaiter.bytes += body.length
    if (streamWaiter.bytes > MAX_STREAM_BYTES) {
      const active = streamWaiter
      streamWaiter = null
      active.chunks.length = 0
      active.settle(null)
      return
    }
    const decoded = streamWaiter.decoder.decode(body, { stream: true })
    if (decoded === '') return
    streamWaiter.chunks.push(decoded)
    const active = streamWaiter
    const matched = active.match(decoded, () => active.chunks.join(''))
    if (matched !== null) {
      streamWaiter = null
      active.chunks.length = 0
      active.settle(matched)
    }
  }

  const handleSessionText = (text: string, onServerInfo?: (info: RemoteDaemonInfo) => void) => {
    let envelope: Record<string, unknown> | null = null
    try {
      envelope = asPlainObject(JSON.parse(text))
    } catch {
      return
    }
    if (envelope?.type !== 'session') return
    const message = asPlainObject(envelope.message)
    if (message === null) return
    const type = stringOf(message.type)
    const payload = asPlainObject(message.payload)
    if (type === 'status' && payload?.status === 'server_info') {
      onServerInfo?.(daemonInfoFromServerInfo(payload))
      return
    }
    if (type === 'terminal_stream_exit') {
      const exitId = stringOf(payload?.terminalId)
      if (exitId === undefined || exitId === terminalId) {
        terminalSlot = null
        if (streamWaiter !== null) {
          const active = streamWaiter
          streamWaiter = null
          active.chunks.length = 0
          active.settle(null)
        }
      }
      return
    }
    const requestId = stringOf(payload?.requestId)
    if (requestId === undefined) return
    const waiter = rpcWaiters.get(requestId)
    if (waiter !== undefined && waiter.responseType === type) {
      rpcWaiters.delete(requestId)
      waiter.settle(payload)
    }
  }

  const rpc = (
    message: Record<string, unknown>,
    responseType: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | null> => {
    const current = socket
    if (closed || current === null || signal?.aborted) return Promise.resolve(null)
    const requestId = randomBytes(8).toString('hex')
    return new Promise((resolve) => {
      let settled = false
      const done = (payload: Record<string, unknown> | null) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        rpcWaiters.delete(requestId)
        resolve(payload)
      }
      const onAbort = () => { done(null) }
      const timer = setTimeout(() => { done(null) }, timeoutMs)
      timer.unref()
      signal?.addEventListener('abort', onAbort, { once: true })
      rpcWaiters.set(requestId, { responseType, settle: done })
      if (!sendText(current, { type: 'session', message: { ...message, requestId } })) done(null)
    })
  }

  return {
    connect(signal) {
      if (closed || socket !== null || signal?.aborted) return Promise.resolve({ status: 'offline' })
      return new Promise<SocketConnectResult>((resolve) => {
        let settled = false
        let sawOpen = false
        let e2eeReady = parsed.mode === 'direct'
        let retryTimer: ReturnType<typeof setInterval> | null = null
        let handshake: ReturnType<typeof createNoiseClient> | null = null

        const finish = (outcome: SocketConnectResult) => {
          if (settled) return
          settled = true
          cancelConnect = null
          if (retryTimer !== null) clearInterval(retryTimer)
          clearTimeout(timeoutTimer)
          signal?.removeEventListener('abort', onAbort)
          if (outcome.status !== 'connected') {
            tearDown(outcome.status === 'offline' && sawOpen ? CLOSE_HANDSHAKE_FAILED : 1000)
          }
          resolve(outcome)
        }

        const onAbort = () => { finish({ status: 'offline' }) }
        cancelConnect = () => { finish({ status: parsed.mode === 'direct' ? 'fallback' : 'offline' }) }
        signal?.addEventListener('abort', onAbort, { once: true })

        const timeoutTimer = setTimeout(() => {
          finish({ status: parsed.mode === 'direct' || !sawOpen ? 'fallback' : 'offline' })
        }, handshakeTimeoutMs)
        timeoutTimer.unref()

        const sendClientHello = (target: SocketLike) => {
          sendText(target, {
            type: 'hello',
            clientId: `dsh-context-${randomBytes(6).toString('hex')}`,
            clientType: 'cli',
            protocolVersion: 1,
            capabilities: { explicit_event_subscriptions: true, owned_subscriptions: true },
          })
        }

        let ws: SocketLike
        try {
          ws = factory(parsed.wsUrl)
          ws.binaryType = 'arraybuffer'
        } catch {
          finish({ status: 'fallback' })
          return
        }
        socket = ws

        ws.onopen = () => {
          sawOpen = true
          if (parsed.mode === 'direct') {
            opened = true
            sendClientHello(ws)
            return
          }
          try {
            handshake = createNoiseClient(parsed.daemonPublicKey)
            const dummyKey = publicKeyToRaw(generateKeyPairSync('x25519').publicKey).toString('base64')
            const helloText = JSON.stringify({
              type: 'e2ee_hello',
              key: dummyKey,
              capabilities: { binaryCiphertext: true },
              protected: { v: 1, message: handshake.msg1.toString('base64') },
            })
            ws.send(helloText)
            if (!e2eeReady && !settled) {
              retryTimer = setInterval(() => {
                try {
                  ws.send(helloText)
                } catch {}
              }, handshakeRetryMs)
              retryTimer.unref()
            }
          } catch {
            finish({ status: 'offline' })
          }
        }

        ws.onmessage = (event) => {
          const binary = typeof event.data === 'string' ? null : payloadToBuffer(event.data)
          if (!e2eeReady) {
            if (typeof event.data !== 'string') return
            let ready: Record<string, unknown> | null = null
            try {
              ready = asPlainObject(JSON.parse(event.data))
            } catch {
              return
            }
            if (ready?.type !== 'e2ee_ready') return
            if (retryTimer !== null) {
              clearInterval(retryTimer)
              retryTimer = null
            }
            const protectedEnvelope = ready.protected
            if (protectedEnvelope === undefined) {
              finish({ status: parsed.mode === 'relay' && parsed.minimumProtected ? 'offline' : 'legacy' })
              return
            }
            const envelope = asPlainObject(protectedEnvelope)
            const message = stringOf(envelope?.message)
            if (handshake === null || envelope?.v !== 1 || message === undefined) {
              finish({ status: 'offline' })
              return
            }
            try {
              const keys = handshake.finish(Buffer.from(message, 'base64'))
              handshake = null
              sendCipher = keys.send
              receiveCipher = keys.receive
              e2eeReady = true
              opened = true
              sendClientHello(ws)
            } catch {
              finish({ status: 'offline' })
            }
            return
          }

          if (receiveCipher !== null) {
            if (typeof event.data === 'string' && event.data.trimStart().startsWith('{')) {
              try {
                if (asPlainObject(JSON.parse(event.data))?.type === 'e2ee_ready') return
              } catch {}
            }
            let decoded: { kind: 'text' | 'binary'; data: Buffer }
            try {
              const wire = binary ?? (typeof event.data === 'string' ? Buffer.from(event.data, 'base64') : null)
              if (wire === null) return
              if (wire.length > MAX_RECORD_BYTES) throw new Error('Protected record too large')
              decoded = decodeProtectedRecord(wire, receiveCipher)
            } catch {
              tearDown(CLOSE_RECORD_FAILED, 'Record decode failed')
              finish({ status: 'offline' })
              return
            }
            if (decoded.kind === 'binary') {
              handleBinaryPayload(decoded.data)
            } else {
              handleSessionText(decoded.data.toString('utf8'), (info) => { finish({ status: 'connected', info }) })
            }
            return
          }

          if (binary !== null) handleBinaryPayload(binary)
          else if (typeof event.data === 'string') {
            handleSessionText(event.data, (info) => { finish({ status: 'connected', info }) })
          }
        }

        ws.onerror = () => {
          if (!settled && !sawOpen) finish({ status: 'fallback' })
        }

        ws.onclose = () => {
          if (!settled) {
            finish({ status: parsed.mode === 'direct' || !sawOpen ? 'fallback' : 'offline' })
          } else {
            tearDown()
          }
        }
      })
    },

    async openTerminal(terminalOptions, signal) {
      if (!opened || closed || signal?.aborted) return null
      if (terminalId !== null) {
        const previous = terminalId
        terminalId = null
        terminalSlot = null
        await rpc({ type: 'kill_terminal_request', terminalId: previous }, 'kill_terminal_response', killTimeoutMs)
      }
      const created = await rpc({
        type: 'create_terminal_request',
        cwd: terminalOptions.cwd,
        name: terminalOptions.name,
        ...(terminalOptions.command === undefined ? {} : { command: terminalOptions.command }),
        ...(terminalOptions.args === undefined ? {} : { args: terminalOptions.args }),
      }, 'create_terminal_response', rpcTimeoutMs, signal)
      const terminal = asPlainObject(created?.terminal)
      const id = stringOf(terminal?.id)
      if (id === undefined || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u.test(id)) return null
      terminalId = id
      const subscribed = await rpc({
        type: 'subscribe_terminal_request',
        terminalId: id,
        restore: { mode: 'live' },
      }, 'subscribe_terminal_response', rpcTimeoutMs, signal)
      const slot = subscribed?.slot
      if (subscribed === null || subscribed.error != null || typeof slot !== 'number' || !Number.isInteger(slot) || slot < 0 || slot > 255) {
        terminalId = null
        await rpc({ type: 'kill_terminal_request', terminalId: id }, 'kill_terminal_response', killTimeoutMs)
        return null
      }
      terminalSlot = slot
      return id
    },

    sendTerminalAndWait<T>(
      input: readonly string[],
      match: (latest: string, all: () => string) => T | null,
      timeoutMs: number,
      signal?: AbortSignal,
    ): Promise<T | null> {
      const current = socket
      const ready = opened && !closed && current !== null && terminalId !== null && terminalSlot !== null && streamWaiter === null
      if (!ready || signal?.aborted) {
        return Promise.resolve(null)
      }
      return new Promise((resolve) => {
        let settled = false
        const isSettled = () => settled
        const done = (value: T | null) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          if (streamWaiter?.settle === done) streamWaiter = null
          resolve(value)
        }
        const onAbort = () => { done(null) }
        const timer = setTimeout(() => { done(null) }, timeoutMs)
        timer.unref()
        signal?.addEventListener('abort', onAbort, { once: true })
        streamWaiter = {
          chunks: [],
          bytes: 0,
          decoder: new TextDecoder('utf-8'),
          match,
          settle: done as (value: unknown) => void,
        }
        for (const chunk of input) {
          if (isSettled()) break
          if (!sendText(current, {
            type: 'session',
            message: {
              type: 'terminal_input',
              terminalId,
              message: { type: 'input', data: chunk },
            },
          })) {
            done(null)
            return
          }
        }
      })
    },

    async close() {
      const id = terminalId
      if (id !== null && opened && !closed) {
        terminalId = null
        await rpc({ type: 'kill_terminal_request', terminalId: id }, 'kill_terminal_response', killTimeoutMs)
      }
      tearDown()
    },
  }
}
