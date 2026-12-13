import { Buffer } from 'node:buffer'
import {
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  type KeyObject,
} from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import {
  createNoiseClient,
  createPaseoSocketSession,
  decodeProtectedRecord,
  encodeProtectedRecord,
  NoiseCipherState,
  parsePaseoSocketEndpoint,
  type PaseoSocketSession,
  type SocketCloseEvent,
  type SocketLike,
  type SocketMessageEvent,
} from '../../src/host/external/paseoRelaySocket'
import { createPaseoRelayTransport } from '../../src/host/external/remoteTransport'
import type { CommandResult, CommandRunner } from '../../src/host/external/remoteTypes'

const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')
const NOISE_PROTOCOL = Buffer.from('Noise_NK_25519_ChaChaPoly_SHA256')
const NOISE_PROLOGUE = Buffer.from('paseo-relay-e2ee/1')
const sample = { relPath: 'paseo/agents/proj/agent.json', absPath: '/home/demo/.paseo/agents/proj/agent.json' }

function rawToPublicKey(raw: Buffer): KeyObject {
  return createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' })
}

function publicKeyToRaw(key: KeyObject): Buffer {
  return key.export({ format: 'der', type: 'spki' }).subarray(X25519_SPKI_PREFIX.length)
}

function sha256(data: Buffer): Buffer {
  return createHash('sha256').update(data).digest()
}

function hkdf2(ck: Buffer, ikm: Buffer): [Buffer, Buffer] {
  const temp = createHmac('sha256', ck).update(ikm).digest()
  const o1 = createHmac('sha256', temp).update(Buffer.from([1])).digest()
  const o2 = createHmac('sha256', temp).update(Buffer.concat([o1, Buffer.from([2])])).digest()
  return [o1, o2]
}

interface KeyPair {
  publicKey: KeyObject
  privateKey: KeyObject
}

function responderHandshake(staticPair: KeyPair, msg1: Buffer, responseParams: Buffer = Buffer.from([1, 1])) {
  let h: Buffer = Buffer.from(NOISE_PROTOCOL)
  let ck: Buffer = Buffer.from(NOISE_PROTOCOL)
  let cipher = new NoiseCipherState()
  const mixHash = (d: Buffer) => { h = sha256(Buffer.concat([h, d])) }
  const mixKey = (ikm: Buffer) => {
    const [nck, k] = hkdf2(ck, ikm)
    ck = nck
    cipher = new NoiseCipherState(k)
  }
  const sPub = publicKeyToRaw(staticPair.publicKey)
  mixHash(NOISE_PROLOGUE)
  mixHash(sPub)
  const re = msg1.subarray(0, 32)
  mixHash(re)
  mixKey(diffieHellman({ privateKey: staticPair.privateKey, publicKey: rawToPublicKey(re) }))
  const ct1 = msg1.subarray(32)
  const offered = cipher.decrypt(h, ct1)
  mixHash(ct1)
  const eph = generateKeyPairSync('x25519')
  const ePub = publicKeyToRaw(eph.publicKey)
  mixHash(ePub)
  mixKey(diffieHellman({ privateKey: eph.privateKey, publicKey: rawToPublicKey(re) }))
  const ct2 = cipher.encrypt(h, responseParams)
  mixHash(ct2)
  const [recvKey, sendKey] = hkdf2(ck, Buffer.alloc(0))
  return {
    offered,
    msg2: Buffer.concat([ePub, ct2]),
    receive: new NoiseCipherState(recvKey),
    send: new NoiseCipherState(sendKey),
  }
}

function makeOfferUrl(overrides: Record<string, unknown> = {}, pubKey?: Buffer): string {
  const key = (pubKey ?? publicKeyToRaw(generateKeyPairSync('x25519').publicKey)).toString('base64')
  const payload = {
    v: 2,
    serverId: 'srv_demo',
    daemonPublicKeyB64: key,
    relay: { endpoint: 'relay.example.test:443', useTls: true },
    ...overrides,
  }
  return `https://app.paseo.sh/#offer=${Buffer.from(JSON.stringify(payload)).toString('base64url')}`
}

class FakeSocket implements SocketLike {
  binaryType = 'blob'
  readyState = 0
  sent: Array<string | ArrayBuffer | Uint8Array> = []
  closedWith: Array<{ code?: number; reason?: string }> = []
  onopen: ((event: unknown) => void) | null = null
  onmessage: ((event: SocketMessageEvent) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onclose: ((event: SocketCloseEvent) => void) | null = null
  onSend?: (data: string | ArrayBuffer | Uint8Array) => void
  throwOnSend = false
  throwOnClose = false

  send(data: string | ArrayBuffer | Uint8Array): void {
    if (this.throwOnSend) throw new Error('send boom')
    this.sent.push(data)
    this.onSend?.(data)
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3
    this.closedWith.push({ code, reason })
    if (this.throwOnClose) throw new Error('close boom')
  }

  open(): void {
    this.readyState = 1
    this.onopen?.({})
  }

  receive(data: unknown): void {
    this.onmessage?.({ data })
  }

  error(event: unknown = {}): void {
    this.onerror?.(event)
  }

  drop(code = 1006, reason = ''): void {
    this.readyState = 3
    this.onclose?.({ code, reason })
  }
}

function shellFrame(nonce: string, data: Buffer, digest?: string): string {
  const payload = data.toString('base64')
  const hash = digest ?? createHash('sha256').update(payload).digest('hex')
  return `\x1b[3J\x1b[2J\x1b[H\nDSHCTX_BEGIN:${nonce}:${hash}\n${payload}\nDSHCTX_END:${nonce}\n`
}

function makeRelayPeer(options: {
  staticPair?: KeyPair
  legacy?: boolean
  badProtected?: Record<string, unknown>
  responseParams?: Buffer
  duplicateReady?: boolean
  termError?: boolean
  badTermId?: string
  badSub?: Record<string, unknown>
  onInput?: (text: string, sendBin: (opcode: number, slot: number, data: Buffer) => void, sendSession: (msg: Record<string, unknown>) => void) => void
} = {}) {
  const staticPair = options.staticPair ?? generateKeyPairSync('x25519')
  const pubRaw = publicKeyToRaw(staticPair.publicKey)
  const offer = makeOfferUrl({}, pubRaw)
  let ws!: FakeSocket
  let peerSend: NoiseCipherState | null = null
  let peerRecv: NoiseCipherState | null = null
  let slot = 3
  const sendEncText = (obj: unknown) => {
    const wire = encodeProtectedRecord('text', Buffer.from(JSON.stringify(obj)), peerSend!)
    ws.receive(wire.toString('base64'))
  }
  const sendEncBin = (opcode: number, frameSlot: number, payload: Buffer) => {
    const body = Buffer.concat([Buffer.from([opcode, frameSlot]), payload])
    const wire = encodeProtectedRecord('binary', body, peerSend!)
    ws.receive(wire.buffer.slice(wire.byteOffset, wire.byteOffset + wire.byteLength))
  }
  const factory = () => {
    ws = new FakeSocket()
    ws.onSend = (raw) => {
      if (peerRecv === null) {
        const msg = JSON.parse(String(raw)) as { type?: string; protected?: { message?: string } }
        if (msg.type !== 'e2ee_hello') return
        if (options.legacy) { ws.receive(JSON.stringify({ type: 'e2ee_ready', capabilities: { binaryCiphertext: true } })); return }
        if (options.badProtected !== undefined) { ws.receive(JSON.stringify({ type: 'e2ee_ready', protected: options.badProtected })); return }
        const hs = responderHandshake(staticPair, Buffer.from(msg.protected!.message!, 'base64'), options.responseParams)
        peerRecv = hs.receive
        peerSend = hs.send
        const readyText = JSON.stringify({ type: 'e2ee_ready', protected: { v: 1, message: hs.msg2.toString('base64') } })
        ws.receive(readyText)
        if (options.duplicateReady) ws.receive(readyText)
        return
      }
      const decoded = decodeProtectedRecord(Buffer.from(String(raw), 'base64'), peerRecv)
      const parsed = JSON.parse(decoded.data.toString('utf8')) as { type?: string; message?: Record<string, unknown> }
      if (parsed.type === 'hello') {
        sendEncText({ type: 'session', message: { type: 'status', payload: { status: 'server_info', serverId: 'srv_demo', hostname: 'citrus', daemonVersion: '0.14.0', home: '/home/demo' } } })
        return
      }
      if (parsed.type === 'session' && parsed.message) {
        const m = parsed.message
        if (m.type === 'create_terminal_request') {
          sendEncText({ type: 'session', message: { type: 'create_terminal_response', payload: options.termError ? { terminal: null, error: 'spawn failed', requestId: m.requestId } : { terminal: { id: options.badTermId ?? 'term-1' }, error: null, requestId: m.requestId } } })
        } else if (m.type === 'subscribe_terminal_request') {
          sendEncText({ type: 'session', message: { type: 'subscribe_terminal_response', payload: options.badSub ?? { terminalId: m.terminalId, slot, requestId: m.requestId } } })
        } else if (m.type === 'kill_terminal_request') {
          sendEncText({ type: 'session', message: { type: 'kill_terminal_response', payload: { terminalId: m.terminalId, success: true, requestId: m.requestId } } })
        } else if (m.type === 'terminal_input') {
          const inner = m.message as { data: string }
          options.onInput?.(inner.data, sendEncBin, msg => sendEncText({ type: 'session', message: msg }))
        }
      }
    }
    queueMicrotask(() => ws.open())
    return ws
  }
  return { offer, factory, getSocket: () => ws, sendEncText, sendEncBin, setSlot: (n: number) => { slot = n } }
}

describe('parsePaseoSocketEndpoint', () => {
  const pubKey = publicKeyToRaw(generateKeyPairSync('x25519').publicKey)
  const pubB64 = pubKey.toString('base64')

  it('parses offer URLs, relay URIs, ws URLs, and host:port endpoints', () => {
    const tlsOffer = parsePaseoSocketEndpoint(makeOfferUrl({ minimumSecurityMode: 'protected' }, pubKey))
    expect(tlsOffer).toEqual({
      mode: 'relay',
      wsUrl: 'wss://relay.example.test:443/ws?serverId=srv_demo&role=client&v=2',
      serverId: 'srv_demo',
      daemonPublicKey: pubKey,
      minimumProtected: true,
    })

    const implicitTls = parsePaseoSocketEndpoint(makeOfferUrl({ relay: { endpoint: '[::1]:443' } }, pubKey))
    expect(implicitTls).toMatchObject({ mode: 'relay', wsUrl: 'wss://[::1]:443/ws?serverId=srv_demo&role=client&v=2', minimumProtected: false })

    const plainOffer = parsePaseoSocketEndpoint(makeOfferUrl({ relay: { endpoint: '127.0.0.1:8787' } }, pubKey))
    expect(plainOffer).toMatchObject({ mode: 'relay', wsUrl: 'ws://127.0.0.1:8787/ws?serverId=srv_demo&role=client&v=2' })

    const relayUri = `relay://relay.example.test:443/srv_1?key=${encodeURIComponent(pubB64)}&ssl=true&security=protected`
    expect(parsePaseoSocketEndpoint(relayUri)).toEqual({
      mode: 'relay',
      wsUrl: 'wss://relay.example.test:443/ws?serverId=srv_1&role=client&v=2',
      serverId: 'srv_1',
      daemonPublicKey: pubKey,
      minimumProtected: true,
    })
    expect(parsePaseoSocketEndpoint(`relay://relay.example.test:443/srv_1?key=${encodeURIComponent(pubB64)}`)).toMatchObject({
      mode: 'relay',
      wsUrl: 'wss://relay.example.test:443/ws?serverId=srv_1&role=client&v=2',
    })
    expect(parsePaseoSocketEndpoint(`https://app.paseo.sh/#connect=${encodeURIComponent(relayUri)}`)).toMatchObject({
      mode: 'relay',
      serverId: 'srv_1',
    })

    expect(parsePaseoSocketEndpoint('ws://127.0.0.1:6767')).toEqual({ mode: 'direct', wsUrl: 'ws://127.0.0.1:6767/ws' })
    expect(parsePaseoSocketEndpoint('wss://host.test/custom')).toEqual({ mode: 'direct', wsUrl: 'wss://host.test/custom' })
    expect(parsePaseoSocketEndpoint('127.0.0.1:6767')).toEqual({ mode: 'direct', wsUrl: 'ws://127.0.0.1:6767/ws' })
    expect(parsePaseoSocketEndpoint('[::1]:6767')).toEqual({ mode: 'direct', wsUrl: 'ws://[::1]:6767/ws' })
  })

  it.each([
    '', 'has space', 'https://app.paseo.sh/#offer=', 'https://app.paseo.sh/#offer=!!!',
    makeOfferUrl({ v: 1 }, pubKey), makeOfferUrl({ minimumSecurityMode: 'legacy' }, pubKey),
    makeOfferUrl({ serverId: 'bad/id' }, pubKey), makeOfferUrl({ daemonPublicKeyB64: 'not-base64' }, pubKey),
    makeOfferUrl({ daemonPublicKeyB64: Buffer.alloc(16).toString('base64') }, pubKey),
    makeOfferUrl({ relay: { endpoint: 'host:0' } }, pubKey), makeOfferUrl({ relay: { endpoint: 'host:99999' } }, pubKey),
    makeOfferUrl({ relay: { endpoint: 'bad host:443' } }, pubKey), 'https://app.paseo.sh/#connect=%E0%A4%A',
    `relay://user@relay.test:443/srv?key=${encodeURIComponent(pubB64)}`,
    `relay://relay.test:443/srv?key=${encodeURIComponent(pubB64)}&password=sec`,
    `relay://relay.test:443/srv?key=${encodeURIComponent(pubB64)}&security=bad`,
    'relay://relay.test:443/srv', 'relay://[bad', 'ws://user:pass@host:6767/ws', 'ws://[bad', 'https://plain.example.test',
  ])('rejects invalid or unsupported endpoint %s', raw => {
    expect(parsePaseoSocketEndpoint(raw)).toBeNull()
  })
})

describe('Noise_NK handshake and protected record framing', () => {
  it('completes a Noise_NK handshake and round-trips single, empty, and multi-chunk records', () => {
    const daemonPair = generateKeyPairSync('x25519')
    const client = createNoiseClient(publicKeyToRaw(daemonPair.publicKey))
    const server = responderHandshake(daemonPair, client.msg1)
    expect(server.offered).toEqual(Buffer.from([1, 1]))
    const keys = client.finish(server.msg2)
    expect(keys.binaryCiphertext).toBe(true)

    const empty = encodeProtectedRecord('text', Buffer.alloc(0), keys.send)
    expect(decodeProtectedRecord(empty, server.receive)).toEqual({ kind: 'text', data: Buffer.alloc(0) })

    const big = Buffer.alloc(140_000, 0x61)
    const wire = encodeProtectedRecord('binary', big, server.send)
    expect(decodeProtectedRecord(wire, keys.receive)).toEqual({ kind: 'binary', data: big })

    keys.send.clear()
    keys.receive.clear()
    expect(() => keys.send.encrypt(Buffer.alloc(0), Buffer.from('x'))).toThrow('Nonce exhausted')
    expect(() => keys.receive.decrypt(Buffer.alloc(0), Buffer.from('x'))).toThrow('Nonce exhausted')
  })

  it('rejects malformed keys, low-order DH points, tampered ciphertexts, and invalid protected records', () => {
    const plain = new NoiseCipherState()
    expect(plain.encrypt(Buffer.alloc(0), Buffer.from('hi'))).toEqual(Buffer.from('hi'))
    expect(plain.decrypt(Buffer.alloc(0), Buffer.from('hi'))).toEqual(Buffer.from('hi'))

    const exhausted = new NoiseCipherState(Buffer.alloc(32, 1), (1n << 64n) - 1n)
    expect(() => exhausted.encrypt(Buffer.alloc(0), Buffer.from('x'))).toThrow('Nonce exhausted')
    expect(() => exhausted.decrypt(Buffer.alloc(0), Buffer.alloc(20))).toThrow('Nonce exhausted')

    const keyed = new NoiseCipherState(Buffer.alloc(32, 2))
    expect(() => keyed.decrypt(Buffer.alloc(0), Buffer.alloc(4))).toThrow('Ciphertext too short')

    expect(() => createNoiseClient(Buffer.alloc(16))).toThrow('Invalid remote static key')
    expect(() => createNoiseClient(Buffer.alloc(32, 0))).toThrow()

    const daemonPair = generateKeyPairSync('x25519')
    const clientA = createNoiseClient(publicKeyToRaw(daemonPair.publicKey))
    expect(() => clientA.finish(Buffer.alloc(10))).toThrow('Invalid Noise response')

    const clientB = createNoiseClient(publicKeyToRaw(daemonPair.publicKey))
    const badParams = responderHandshake(daemonPair, clientB.msg1, Buffer.from([2, 0]))
    expect(() => clientB.finish(badParams.msg2)).toThrow('Invalid protected handshake parameters')

    const craft = (chunks: Buffer[]) => {
      const k = Buffer.alloc(32, 7)
      const s = new NoiseCipherState(k)
      const r = new NoiseCipherState(k)
      const wire = Buffer.concat(chunks.map(pt => {
        const ct = s.encrypt(Buffer.alloc(0), pt)
        const p = Buffer.alloc(2)
        p.writeUInt16BE(ct.length, 0)
        return Buffer.concat([p, ct])
      }))
      return { wire, r }
    }

    const r0 = new NoiseCipherState(Buffer.alloc(32, 7))
    expect(() => decodeProtectedRecord(Buffer.alloc(0), r0)).toThrow('Incomplete protected record')
    expect(() => decodeProtectedRecord(Buffer.from([0]), r0)).toThrow('Truncated record header')
    expect(() => decodeProtectedRecord(Buffer.from([0, 5, 0, 0, 0, 0, 0]), r0)).toThrow('Invalid protected chunk length')

    const badKind = craft([Buffer.from([9, 3, 0, 0, 0, 0])])
    expect(() => decodeProtectedRecord(badKind.wire, badKind.r)).toThrow('Invalid protected chunk header')

    const noFirst = craft([Buffer.from([0, 2, 0, 0, 0, 0])])
    expect(() => decodeProtectedRecord(noFirst.wire, noFirst.r)).toThrow('Invalid first chunk')

    const badFinal = craft([Buffer.from([0, 1, 0, 0, 0, 0])])
    expect(() => decodeProtectedRecord(badFinal.wire, badFinal.r)).toThrow('Invalid final chunk flag')

    const wrongBody = craft([Buffer.from([0, 3, 0, 0, 0, 4, 1, 2])])
    expect(() => decodeProtectedRecord(wrongBody.wire, wrongBody.r)).toThrow('Unexpected chunk payload length')

    const trailing = craft([Buffer.from([0, 3, 0, 0, 0, 0]), Buffer.from([0, 2, 0, 0, 0, 0])])
    expect(() => decodeProtectedRecord(trailing.wire, trailing.r)).toThrow('Unexpected trailing chunk')

    const chunk1 = Buffer.alloc(6 + 65_513)
    chunk1[0] = 0
    chunk1[1] = 1
    chunk1.writeUInt32BE(65_515, 2)
    const badCont = craft([chunk1, Buffer.from([1, 2, 0, 1, 0, 0, 0, 0])])
    expect(() => decodeProtectedRecord(badCont.wire, badCont.r)).toThrow('Inconsistent continuation chunk')

    const truncatedSecond = craft([chunk1])
    expect(() => decodeProtectedRecord(truncatedSecond.wire, truncatedSecond.r)).toThrow('Incomplete protected record')
  })
})

describe('createPaseoSocketSession', () => {
  it('connects over encrypted Relay WS, ignores duplicate ready/noise frames, streams terminal output, and closes cleanly', async () => {
    const peer = makeRelayPeer({
      duplicateReady: true,
      onInput: (text, sendBin, sendSession) => {
        if (text === 'go\n') {
          sendBin(0x01, 99, Buffer.from('wrong-slot'))
          sendBin(0x02, 3, Buffer.from('wrong-op'))
          sendBin(0x01, 3, Buffer.from(''))
          sendSession({ type: 'unrelated', payload: {} })
          sendBin(0x01, 3, Buffer.from('part-1:'))
          sendBin(0x05, 3, Buffer.from('part-2:DONE'))
        }
      },
    })
    const session = createPaseoSocketSession(peer.offer, { webSocketFactory: peer.factory })!
    const connected = await session.connect()
    expect(connected).toEqual({
      status: 'connected',
      info: { serverId: 'srv_demo', hostname: 'citrus', version: '0.14.0', homeDir: '/home/demo' },
    })

    const term = await session.openTerminal({ cwd: '/', name: 'worker', command: 'python3', args: ['-u'] })
    expect(term).toBe('term-1')

    const output = await session.sendTerminalAndWait(
      ['go\n', 'ignored-after-settle\n'],
      (_latest, all) => (all().includes('DONE') ? all() : null),
      5_000,
    )
    expect(output).toBe('part-1:part-2:DONE')
    await session.close()
    await session.close()
    expect(peer.getSocket().closedWith.length).toBeGreaterThanOrEqual(1)
  })

  it('uses global WebSocket by default, clears async retry timers, and handles in-flight aborts and drops', async () => {
    const staticPair = generateKeyPairSync('x25519')
    const pubRaw = publicKeyToRaw(staticPair.publicKey)
    const offer = makeOfferUrl({}, pubRaw)
    let createdUrl = ''
    let ws!: FakeSocket
    let peerSend: NoiseCipherState | null = null
    let peerRecv: NoiseCipherState | null = null
    class StubWebSocket extends FakeSocket {
      constructor(url: string) {
        super()
        createdUrl = url
        ws = this
        this.onSend = (raw) => {
          if (peerRecv === null) {
            const msg = JSON.parse(String(raw)) as { type?: string; protected?: { message?: string } }
            if (msg.type !== 'e2ee_hello') return
            const hs = responderHandshake(staticPair, Buffer.from(msg.protected!.message!, 'base64'))
            peerRecv = hs.receive
            peerSend = hs.send
            queueMicrotask(() => {
              this.receive(JSON.stringify({ type: 'e2ee_ready', protected: { v: 1, message: hs.msg2.toString('base64') } }))
            })
            return
          }
          const decoded = decodeProtectedRecord(Buffer.from(String(raw), 'base64'), peerRecv)
          const parsed = JSON.parse(decoded.data.toString('utf8')) as { type?: string; message?: Record<string, unknown> }
          if (parsed.type === 'hello') {
            const wire = encodeProtectedRecord('text', Buffer.from(JSON.stringify({
              type: 'session',
              message: { type: 'status', payload: { status: 'server_info' } },
            })), peerSend!)
            this.receive(wire.toString('base64'))
          }
        }
        queueMicrotask(() => this.open())
      }
    }
    const originalWs = globalThis.WebSocket
    Object.defineProperty(globalThis, 'WebSocket', { value: StubWebSocket, configurable: true })
    try {
      const session = createPaseoSocketSession(offer)!
      expect(await session.connect()).toEqual({ status: 'connected', info: {} })
      expect(createdUrl).toContain('role=client&v=2')
      expect(await session.sendTerminalAndWait(['x'], () => 'y', 100)).toBeNull()

      const body = Buffer.from([0x01, 0, 65])
      const idleBin = encodeProtectedRecord('binary', body, peerSend!)
      ws.receive(idleBin.buffer.slice(idleBin.byteOffset, idleBin.byteOffset + idleBin.byteLength))

      const abortRpc = new AbortController()
      const pendingRpc = session.openTerminal({ cwd: '/', name: 'aborted' }, abortRpc.signal)
      abortRpc.abort()
      expect(await pendingRpc).toBeNull()

      const dropRpc = session.openTerminal({ cwd: '/', name: 'dropped' })
      ws.drop()
      expect(await dropRpc).toBeNull()

      const defaultTransport = createPaseoRelayTransport('127.0.0.1:6767')
      peerRecv = null
      peerSend = null
      await defaultTransport.dispose?.()
    } finally {
      Object.defineProperty(globalThis, 'WebSocket', { value: originalWs, configurable: true })
    }

    const abortDuringConnect = new AbortController()
    const abortConnectSession = createPaseoSocketSession(offer, {
      webSocketFactory: () => {
        const s = new FakeSocket()
        queueMicrotask(() => { s.open(); abortDuringConnect.abort() })
        return s
      },
    })!
    expect(abortDuringConnect.signal.aborted).toBe(false)
    expect(await abortConnectSession.connect(abortDuringConnect.signal)).toEqual({ status: 'offline' })

    const closePending = createPaseoSocketSession(offer, { webSocketFactory: () => new FakeSocket() })!
    const pendingConn = closePending.connect()
    await closePending.close()
    expect(await pendingConn).toEqual({ status: 'offline' })

    const directTimeout = createPaseoSocketSession('127.0.0.1:6767', {
      webSocketFactory: () => { const s = new FakeSocket(); queueMicrotask(() => s.open()); return s },
      handshakeTimeoutMs: 20,
    })!
    expect(await directTimeout.connect()).toEqual({ status: 'fallback' })

    const directSendFail = createPaseoSocketSession('127.0.0.1:6767', {
      webSocketFactory: () => { const s = new FakeSocket(); s.throwOnSend = true; queueMicrotask(() => s.open()); return s },
    })!
    expect(await directSendFail.connect()).toEqual({ status: 'fallback' })

    const relayHelloFail = makeRelayPeer()
    const relayHelloFailSession = createPaseoSocketSession(relayHelloFail.offer, {
      webSocketFactory: () => {
        const s = relayHelloFail.factory()
        const prev = s.onSend
        s.onSend = (raw) => { s.throwOnSend = true; prev?.(raw) }
        return s
      },
    })!
    expect(await relayHelloFailSession.connect()).toEqual({ status: 'offline' })

    const bigRecord = makeRelayPeer()
    const bigRecordSession = createPaseoSocketSession(bigRecord.offer, { webSocketFactory: bigRecord.factory })!
    await bigRecordSession.connect()
    bigRecord.getSocket().receive(new ArrayBuffer(17 * 1024 * 1024))
    expect(bigRecord.getSocket().closedWith.some(c => c.code === 4003)).toBe(true)

    const idleExitPeer = makeRelayPeer()
    const idleExitSession = createPaseoSocketSession(idleExitPeer.offer, { webSocketFactory: idleExitPeer.factory })!
    await idleExitSession.connect()
    expect(await idleExitSession.openTerminal({ cwd: '/', name: 'a' })).toBe('term-1')
    expect(await idleExitSession.openTerminal({ cwd: '/', name: 'b' })).toBe('term-1')
    const overlap = idleExitSession.sendTerminalAndWait(['a'], () => null, 50)
    expect(await idleExitSession.sendTerminalAndWait(['b'], () => null, 50)).toBeNull()
    await overlap
    idleExitPeer.sendEncText({ type: 'session', message: { type: 'terminal_stream_exit', payload: { terminalId: 'other-term' } } })
    idleExitPeer.sendEncText({ type: 'session', message: { type: 'terminal_stream_exit', payload: { terminalId: 'term-1' } } })
    expect(await idleExitSession.sendTerminalAndWait(['a'], () => 'x', 50)).toBeNull()
    await idleExitSession.close()

    const dropAfterOpen = createPaseoSocketSession(offer, {
      webSocketFactory: () => {
        const s = new FakeSocket()
        queueMicrotask(() => { s.open(); s.drop() })
        return s
      },
    })!
    expect(await dropAfterOpen.connect()).toEqual({ status: 'offline' })

    const sendFailPeer = makeRelayPeer()
    const sendFailSession = createPaseoSocketSession(sendFailPeer.offer, { webSocketFactory: sendFailPeer.factory })!
    await sendFailSession.connect()
    sendFailPeer.getSocket().throwOnSend = true
    expect(await sendFailSession.openTerminal({ cwd: '/', name: 'send-fail' })).toBeNull()

    const midAbort = new AbortController()
    const midAbortPeer = makeRelayPeer()
    const midAbortSession = createPaseoSocketSession(midAbortPeer.offer, {
      webSocketFactory: () => {
        const s = midAbortPeer.factory()
        const prev = s.onSend
        s.onSend = (raw) => {
          prev?.(raw)
          if (s.sent.length === 3) midAbort.abort()
        }
        return s
      },
    })!
    await midAbortSession.connect()
    expect(await midAbortSession.openTerminal({ cwd: '/', name: 'mid-abort' }, midAbort.signal)).toBeNull()
    await midAbortSession.close()

    const badJsonBrace = makeRelayPeer()
    const badJsonSession = createPaseoSocketSession(badJsonBrace.offer, { webSocketFactory: badJsonBrace.factory })!
    await badJsonSession.connect()
    badJsonBrace.getSocket().receive('{not-json')
    expect(badJsonBrace.getSocket().closedWith.some(c => c.code === 4003)).toBe(true)

    const otherJsonBrace = makeRelayPeer()
    const otherJsonSession = createPaseoSocketSession(otherJsonBrace.offer, { webSocketFactory: otherJsonBrace.factory })!
    await otherJsonSession.connect()
    otherJsonBrace.getSocket().receive('{"type":"other"}')
    expect(otherJsonBrace.getSocket().closedWith.some(c => c.code === 4003)).toBe(true)
  })

  it('handles direct ws:// connections, binary/text routing, and close fallback before server_info', async () => {
    let ws!: FakeSocket
    const session = createPaseoSocketSession('127.0.0.1:6767', {
      webSocketFactory: () => {
        ws = new FakeSocket()
        ws.onSend = (raw) => {
          const msg = JSON.parse(String(raw)) as { type?: string; message?: Record<string, unknown> }
          if (msg.type === 'hello') {
            ws.receive('not-json')
            ws.receive(JSON.stringify({ type: 'other' }))
            ws.receive(JSON.stringify({ type: 'session', message: 'bad' }))
            ws.receive(JSON.stringify({ type: 'session', message: { type: 'status', payload: { status: 'server_info', hostname: 'local' } } }))
          } else if (msg.type === 'session' && msg.message?.type === 'create_terminal_request') {
            ws.receive(JSON.stringify({
              type: 'session',
              message: { type: 'create_terminal_response', payload: { terminal: { id: 't1' }, error: null, requestId: msg.message.requestId } },
            }))
          } else if (msg.type === 'session' && msg.message?.type === 'subscribe_terminal_request') {
            ws.receive(JSON.stringify({
              type: 'session',
              message: { type: 'subscribe_terminal_response', payload: { terminalId: 't1', slot: 0, error: null, requestId: msg.message.requestId } },
            }))
          } else if (msg.type === 'session' && msg.message?.type === 'terminal_input') {
            ws.receive(new Uint8Array([0x01, 0, ...Buffer.from('OK')]))
          } else if (msg.type === 'session' && msg.message?.type === 'kill_terminal_request') {
            ws.receive(JSON.stringify({
              type: 'session',
              message: { type: 'kill_terminal_response', payload: { terminalId: 't1', success: true, requestId: msg.message.requestId } },
            }))
          }
        }
        queueMicrotask(() => ws.open())
        return ws
      },
    })!
    expect(await session.connect()).toEqual({ status: 'connected', info: { hostname: 'local' } })
    ws.receive(null)
    ws.error()
    expect(await session.openTerminal({ cwd: '/', name: 'direct' })).toBe('t1')
    expect(await session.sendTerminalAndWait(['x'], (_l, all) => (all() === 'OK' ? 'OK' : null), 2_000)).toBe('OK')
    ws.drop()
    expect(await session.openTerminal({ cwd: '/', name: 'after-drop' })).toBeNull()

    const authDrop = createPaseoSocketSession('127.0.0.1:6767', {
      webSocketFactory: () => {
        const s = new FakeSocket()
        queueMicrotask(() => { s.open(); s.drop(1008, 'password_required') })
        return s
      },
    })!
    expect(await authDrop.connect()).toEqual({ status: 'fallback' })
  })

  it('handles legacy downgrade, protected rejection, retry, errors, timeouts, aborts, stream exit, and size caps', async () => {
    const legacyPeer = makeRelayPeer({ legacy: true })
    expect(await createPaseoSocketSession(legacyPeer.offer, { webSocketFactory: legacyPeer.factory })!.connect()).toEqual({ status: 'legacy' })

    const pub = publicKeyToRaw(generateKeyPairSync('x25519').publicKey)
    const strictOffer = makeOfferUrl({ minimumSecurityMode: 'protected' }, pub)
    expect(await createPaseoSocketSession(strictOffer, { webSocketFactory: legacyPeer.factory })!.connect()).toEqual({ status: 'offline' })

    const badVer = makeRelayPeer({ badProtected: { v: 2, message: 'abc' } })
    expect(await createPaseoSocketSession(badVer.offer, { webSocketFactory: badVer.factory })!.connect()).toEqual({ status: 'offline' })

    const badNoise = makeRelayPeer({ badProtected: { v: 1, message: Buffer.alloc(10).toString('base64') } })
    expect(await createPaseoSocketSession(badNoise.offer, { webSocketFactory: badNoise.factory })!.connect()).toEqual({ status: 'offline' })

    const throwFactory = createPaseoSocketSession(legacyPeer.offer, { webSocketFactory: () => { throw new Error('no ws') } })!
    expect(await throwFactory.connect()).toEqual({ status: 'fallback' })

    const errorBeforeOpen = createPaseoSocketSession(legacyPeer.offer, {
      webSocketFactory: () => {
        const s = new FakeSocket()
        queueMicrotask(() => { s.error(); s.drop() })
        return s
      },
    })!
    expect(await errorBeforeOpen.connect()).toEqual({ status: 'fallback' })

    const timeoutBeforeOpen = createPaseoSocketSession(legacyPeer.offer, {
      webSocketFactory: () => new FakeSocket(),
      handshakeTimeoutMs: 20,
    })!
    expect(await timeoutBeforeOpen.connect()).toEqual({ status: 'fallback' })

    const timeoutAfterOpen = createPaseoSocketSession(legacyPeer.offer, {
      webSocketFactory: () => {
        const s = new FakeSocket()
        queueMicrotask(() => {
          s.open()
          s.receive(new ArrayBuffer(4))
          s.receive('not-json')
          s.receive(JSON.stringify({ type: 'other' }))
        })
        return s
      },
      handshakeTimeoutMs: 40,
      handshakeRetryMs: 12,
    })!
    expect(await timeoutAfterOpen.connect()).toEqual({ status: 'offline' })

    const sendFailsOnOpen = createPaseoSocketSession(legacyPeer.offer, {
      webSocketFactory: () => {
        const s = new FakeSocket()
        s.throwOnSend = true
        queueMicrotask(() => s.open())
        return s
      },
    })!
    expect(await sendFailsOnOpen.connect()).toEqual({ status: 'fallback' })

    const aborted = new AbortController()
    aborted.abort()
    expect(await createPaseoSocketSession(legacyPeer.offer, { webSocketFactory: legacyPeer.factory })!.connect(aborted.signal)).toEqual({ status: 'offline' })

    const badRecord = makeRelayPeer()
    const badRecordSession = createPaseoSocketSession(badRecord.offer, { webSocketFactory: badRecord.factory })!
    expect((await badRecordSession.connect()).status).toBe('connected')
    badRecord.getSocket().receive(12345)
    badRecord.getSocket().receive('!!!bad-record!!!')
    expect(badRecord.getSocket().closedWith.some(c => c.code === 4003)).toBe(true)

    const streamExitPeer = makeRelayPeer({
      onInput: (_t, _b, sendSession) => {
        sendSession({ type: 'terminal_stream_exit', payload: { terminalId: 'term-1' } })
      },
    })
    const exitSession = createPaseoSocketSession(streamExitPeer.offer, { webSocketFactory: streamExitPeer.factory })!
    await exitSession.connect()
    await exitSession.openTerminal({ cwd: '/', name: 'x' })
    expect(await exitSession.sendTerminalAndWait(['a'], () => null, 2_000)).toBeNull()
    await exitSession.close()

    const overflowPeer = makeRelayPeer({
      onInput: (_t, sendBin) => {
        sendBin(0x01, 3, Buffer.alloc(9 * 1024 * 1024))
        sendBin(0x01, 3, Buffer.alloc(9 * 1024 * 1024))
      },
    })
    const overflowSession = createPaseoSocketSession(overflowPeer.offer, { webSocketFactory: overflowPeer.factory })!
    await overflowSession.connect()
    await overflowSession.openTerminal({ cwd: '/', name: 'x' })
    expect(await overflowSession.sendTerminalAndWait(['a'], () => null, 2_000)).toBeNull()
    await overflowSession.close()

    const timeoutPeer = makeRelayPeer()
    const timeoutSession = createPaseoSocketSession(timeoutPeer.offer, { webSocketFactory: timeoutPeer.factory, rpcTimeoutMs: 25, killTimeoutMs: 15 })!
    await timeoutSession.connect()
    await timeoutSession.openTerminal({ cwd: '/', name: 'x' })
    expect(await timeoutSession.sendTerminalAndWait(['a'], () => null, 20)).toBeNull()
    const abortRead = new AbortController()
    const pendingRead = timeoutSession.sendTerminalAndWait(['a'], () => null, 5_000, abortRead.signal)
    abortRead.abort()
    expect(await pendingRead).toBeNull()
    timeoutPeer.getSocket().throwOnSend = true
    expect(await timeoutSession.sendTerminalAndWait(['a'], () => null, 5_000)).toBeNull()
    timeoutPeer.getSocket().throwOnClose = true
    await timeoutSession.close()

    const badTerm = makeRelayPeer({ termError: true })
    const badTermSession = createPaseoSocketSession(badTerm.offer, { webSocketFactory: badTerm.factory })!
    await badTermSession.connect()
    expect(await badTermSession.openTerminal({ cwd: '/', name: 'x' })).toBeNull()
    await badTermSession.close()

    const badSub = makeRelayPeer({ badSub: { terminalId: 'term-1', error: 'denied', requestId: 'x' } })
    const badSubSession = createPaseoSocketSession(badSub.offer, { webSocketFactory: badSub.factory, rpcTimeoutMs: 20 })!
    await badSubSession.connect()
    expect(await badSubSession.openTerminal({ cwd: '/', name: 'x' })).toBeNull()
    await badSubSession.close()

    expect(createPaseoSocketSession('invalid')).toBeNull()
    const originalWs = globalThis.WebSocket
    Object.defineProperty(globalThis, 'WebSocket', { value: undefined, configurable: true })
    try {
      expect(createPaseoSocketSession('127.0.0.1:6767')).toBeNull()
    } finally {
      Object.defineProperty(globalThis, 'WebSocket', { value: originalWs, configurable: true })
    }
  })
})

describe('createPaseoRelayTransport with persistent socket', () => {
  it('uses fast socket for probe, listFiles, readChunk, readBatch, and dispose with 1 MiB limits', async () => {
    const requests: Array<[string, unknown[]]> = []
    const peer = makeRelayPeer({
      onInput: (text, sendBin) => {
        const lines = text.split('\n').map(l => l.trim()).filter(Boolean)
        if (lines.at(-1) !== '.') return
        const [mode, args, nonce] = JSON.parse(gunzipSync(Buffer.from(lines.slice(0, -1).join(''), 'base64')).toString()) as [string, unknown[], string]
        requests.push([mode, args])
        let data: Buffer
        if (mode === 'list') {
          data = gzipSync(JSON.stringify({ more: false, files: [[sample.relPath, sample.absPath, 2, 100, 1, null]] }))
        } else if (mode === 'chunk') {
          const hdr = Buffer.alloc(8)
          hdr.writeBigUInt64BE(4n)
          data = Buffer.concat([hdr, gzipSync('abcd')])
        } else {
          data = gzipSync(JSON.stringify([[sample.relPath, 2, Buffer.from('ok').toString('base64')]]))
        }
        sendBin(0x01, 3, Buffer.from(shellFrame(nonce, data)))
      },
    })
    const cliRunner = vi.fn<CommandRunner>()
    const transport = createPaseoRelayTransport(peer.offer, cliRunner, true, ep => createPaseoSocketSession(ep, { webSocketFactory: peer.factory }))

    expect(await transport.probe()).toEqual({ serverId: 'srv_demo', hostname: 'citrus', version: '0.14.0', homeDir: '/home/demo' })
    expect(await transport.listFiles({ prefixes: ['paseo'] })).toEqual([{ relPath: sample.relPath, absPath: sample.absPath, size: 2, mtimeMs: 100, ino: 1 }])
    expect(await transport.readChunk(sample, 0, 1024 * 1024)).toEqual({ data: Buffer.from('abcd'), size: 4, eof: true })
    expect(await transport.readBatch?.([sample])).toEqual([{ relPath: sample.relPath, size: 2, data: Buffer.from('ok') }])
    expect(requests).toEqual([
      ['list', ['', 1024 * 1024, false, ['paseo']]],
      ['chunk', [sample.relPath, sample.absPath, 0, 1024 * 1024, 0, 6]],
      ['batch', [[[sample.relPath, sample.absPath]], 1024 * 1024, 6]],
    ])
    expect(cliRunner).not.toHaveBeenCalled()
    await transport.dispose?.()
  })

  it('falls back to shell bootstrap on open socket, retries mismatched frames, and falls back to CLI for legacy daemons', async () => {
    let openCalls = 0
    let exchangeCalls = 0
    const mockSession: PaseoSocketSession = {
      connect: vi.fn().mockResolvedValue({ status: 'connected', info: { hostname: 'shell-host' } }),
      openTerminal: vi.fn().mockImplementation(async () => (++openCalls === 1 ? null : 'term-shell')),
      sendTerminalAndWait: vi.fn().mockImplementation(async (input, match) => {
        const joined = input.join('')
        const boot = /BOOT:([a-f0-9]{16})/u.exec(joined)?.[1]
        if (boot) {
          expect(match('noise', () => 'noise')).toBeNull()
          const trailing = `DSHCTX_BOOT:${boot}\n${'x'.repeat(120)}`
          return match(trailing, () => trailing)
        }
        if (joined.includes('END\n')) {
          expect(match('warming', () => 'warming')).toBeNull()
          const ready = `DSHCTX_READY:${Buffer.from('{"hostname":"shell-host"}').toString('base64')}:END\n${'y'.repeat(120)}`
          return match(ready, () => ready)
        }
        const lines = joined.split('\n').map((l: string) => l.trim()).filter(Boolean)
        const [, , nonce] = JSON.parse(gunzipSync(Buffer.from(lines.slice(0, -1).join(''), 'base64')).toString()) as [string, unknown[], string]
        expect(match('partial-chunk', () => 'partial-chunk')).toBeNull()
        exchangeCalls++
        if (exchangeCalls === 1) {
          const bad = shellFrame(nonce, gzipSync('{"more":false,"files":[]}'), '0'.repeat(64))
          return match(bad, () => bad)
        }
        if (exchangeCalls === 2) {
          const ok = shellFrame(nonce, gzipSync('{"more":false,"files":[]}')) + 'z'.repeat(120)
          return match(ok, () => ok)
        }
        const err = `DSHCTX_ERR:${nonce}\n`
        return match(err, () => err)
      }),
      close: vi.fn().mockResolvedValue(undefined),
    }

    const transport = createPaseoRelayTransport('https://relay.test/#offer=x', vi.fn(), true, () => mockSession)
    expect(await transport.listFiles()).toEqual([])
    expect(await transport.listFiles()).toBeNull()
    expect(openCalls).toBe(2)
    await transport.dispose?.()

    const cliOk: CommandResult = { stdout: Buffer.from('{"serverId":"srv_legacy","connectedDaemon":"reachable"}'), stderr: '', code: 0 }
    const cliRunner = vi.fn<CommandRunner>().mockResolvedValue(cliOk)
    const legacyTransport = createPaseoRelayTransport('https://relay.test/#offer=x', cliRunner, true, () => ({
      connect: vi.fn().mockResolvedValue({ status: 'legacy' }),
      openTerminal: vi.fn(),
      sendTerminalAndWait: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    }))
    expect(await legacyTransport.probe()).toEqual({ serverId: 'srv_legacy' })
    expect(cliRunner).toHaveBeenCalledTimes(1)

    const offlineRunner = vi.fn<CommandRunner>()
    const offlineTransport = createPaseoRelayTransport('https://relay.test/#offer=x', offlineRunner, true, () => ({
      connect: vi.fn().mockResolvedValue({ status: 'offline' }),
      openTerminal: vi.fn(),
      sendTerminalAndWait: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    }))
    expect(await offlineTransport.probe()).toBeNull()
    expect(await offlineTransport.listFiles()).toBeNull()
    expect(await offlineTransport.readChunk(sample, 0, 1024)).toBeNull()
    expect(await offlineTransport.readBatch?.([sample])).toBeNull()
    expect(offlineRunner).not.toHaveBeenCalled()

    const nullFactoryRunner = vi.fn<CommandRunner>().mockResolvedValue(cliOk)
    const nullFactoryTransport = createPaseoRelayTransport('https://relay.test/#offer=x', nullFactoryRunner, true, () => null)
    expect(await nullFactoryTransport.probe()).toEqual({ serverId: 'srv_legacy' })
  })

  it('falls back cleanly when shell open, boot, ready, or socket exchange fails', async () => {
    const cliFail = vi.fn<CommandRunner>().mockResolvedValue({ stdout: Buffer.alloc(0), stderr: '', code: 1 })
    const makeFailing = (opts: { open2?: string | null; boot?: boolean; ready?: boolean; exchangeNull?: boolean }) =>
      createPaseoRelayTransport('https://relay.test/#offer=x', cliFail, false, () => {
        let openN = 0
        return {
          connect: vi.fn().mockResolvedValue({ status: 'connected', info: { hostname: 'h' } }),
          openTerminal: vi.fn().mockImplementation(async () => (++openN === 1 ? (opts.exchangeNull ? 't1' : null) : (opts.open2 ?? null))),
          sendTerminalAndWait: vi.fn().mockImplementation(async (input) => {
            if (opts.exchangeNull) return null
            const joined = input.join('')
            if (joined.includes('BOOT:')) return opts.boot ? true : null
            return opts.ready ? {} : null
          }),
          close: vi.fn().mockResolvedValue(undefined),
        }
      })

    expect(await makeFailing({ open2: null }).listFiles()).toBeNull()
    expect(await makeFailing({ open2: 't2', boot: false }).readChunk(sample, 0, 1024)).toBeNull()
    expect(await makeFailing({ open2: 't2', boot: true, ready: false }).readBatch?.([sample])).toBeNull()
    expect(await makeFailing({ exchangeNull: true }).listFiles()).toBeNull()

    const mismatchAll = createPaseoRelayTransport('https://relay.test/#offer=x', cliFail, false, () => ({
      connect: vi.fn().mockResolvedValue({ status: 'connected', info: { hostname: 'h' } }),
      openTerminal: vi.fn().mockResolvedValue('t1'),
      sendTerminalAndWait: vi.fn().mockResolvedValue('mismatch'),
      close: vi.fn().mockResolvedValue(undefined),
    }))
    expect(await mismatchAll.listFiles()).toBeNull()

    const fallbackListRunner = vi.fn<CommandRunner>().mockResolvedValue({ stdout: Buffer.alloc(0), stderr: '', code: 1 })
    const fallbackOnList = createPaseoRelayTransport('https://relay.test/#offer=x', fallbackListRunner, false, () => ({
      connect: vi.fn().mockResolvedValue({ status: 'fallback' }),
      openTerminal: vi.fn(),
      sendTerminalAndWait: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    }))
    expect(await fallbackOnList.listFiles()).toBeNull()
    expect(fallbackListRunner).toHaveBeenCalled()

    const throwingConnect = createPaseoRelayTransport('https://relay.test/#offer=x', cliFail, false, () => ({
      connect: vi.fn().mockRejectedValue(new Error('boom')),
      openTerminal: vi.fn(),
      sendTerminalAndWait: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    }))
    expect(await throwingConnect.probe()).toBeNull()

    const throwingUse = createPaseoRelayTransport('https://relay.test/#offer=x', cliFail, false, () => ({
      connect: vi.fn().mockRejectedValue(new Error('boom')),
      openTerminal: vi.fn(),
      sendTerminalAndWait: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    }))
    expect(await throwingUse.listFiles()).toBeNull()

    const throwingExchange = createPaseoRelayTransport('https://relay.test/#offer=x', cliFail, false, () => ({
      connect: vi.fn().mockResolvedValue({ status: 'connected', info: { hostname: 'h' } }),
      openTerminal: vi.fn().mockResolvedValue('t1'),
      sendTerminalAndWait: vi.fn().mockRejectedValue(new Error('ex boom')),
      close: vi.fn().mockResolvedValue(undefined),
    }))
    expect(await throwingExchange.listFiles()).toBeNull()

    const abortSignal = new AbortController()
    abortSignal.abort()
    const abortedTransport = createPaseoRelayTransport('https://relay.test/#offer=x', cliFail, false, () => ({
      connect: vi.fn().mockResolvedValue({ status: 'connected', info: { hostname: 'h' } }),
      openTerminal: vi.fn().mockResolvedValue('t1'),
      sendTerminalAndWait: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    }))
    expect(await abortedTransport.probe(abortSignal.signal)).toBeNull()
    expect(await abortedTransport.listFiles(undefined, abortSignal.signal)).toBeNull()

    const dropBeforeRead = new AbortController()
    const dropBetween = createPaseoRelayTransport('https://relay.test/#offer=x', cliFail, false, () => ({
      connect: vi.fn().mockResolvedValue({ status: 'connected', info: { hostname: 'h' } }),
      openTerminal: vi.fn().mockImplementation(async () => {
        dropBeforeRead.abort()
        return 't1'
      }),
      sendTerminalAndWait: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    }))
    expect(await dropBetween.readChunk(sample, 0, 1024, dropBeforeRead.signal)).toBeNull()

    let connectCount = 0
    const dropOnSecond = createPaseoRelayTransport('https://relay.test/#offer=x', cliFail, false, () => ({
      connect: vi.fn().mockImplementation(async () => (++connectCount === 1
        ? { status: 'connected', info: { hostname: 'h' } }
        : Promise.reject(new Error('reconnect failed')))),
      openTerminal: vi.fn().mockResolvedValue('t1'),
      sendTerminalAndWait: vi.fn().mockImplementationOnce(async () => null),
      close: vi.fn().mockResolvedValue(undefined),
    }))
    const p1 = dropOnSecond.listFiles()
    const p2 = dropOnSecond.readBatch?.([sample])
    expect(await p1).toBeNull()
    expect(await p2).toBeNull()

    for (const stage of ['direct', 'shell', 'boot', 'ready'] as const) {
      const ctrl = new AbortController()
      let opens = 0
      const abortTransport = createPaseoRelayTransport('https://relay.test/#offer=x', cliFail, false, () => ({
        connect: vi.fn().mockResolvedValue({ status: 'connected', info: { hostname: 'h' } }),
        openTerminal: vi.fn().mockImplementation(async () => {
          opens++
          if (stage === 'direct' && opens === 1) { ctrl.abort(); return null }
          if (stage === 'shell' && opens === 2) { ctrl.abort(); return null }
          return opens === 1 ? null : 't2'
        }),
        sendTerminalAndWait: vi.fn().mockImplementation(async (input) => {
          const joined = input.join('')
          if (joined.includes('BOOT:')) {
            if (stage === 'boot') { ctrl.abort(); return null }
            return true
          }
          if (stage === 'ready') { ctrl.abort(); return null }
          return {}
        }),
        close: vi.fn().mockResolvedValue(undefined),
      }))
      expect(await abortTransport.listFiles(undefined, ctrl.signal)).toBeNull()
    }
  })
})
