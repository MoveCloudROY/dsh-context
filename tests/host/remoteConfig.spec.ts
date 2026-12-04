import { Buffer } from 'node:buffer'
import { describe, expect, it, vi } from 'vitest'
import {
  discoverSavedPaseoHosts,
  fallbackHostId,
  parseRemotePaseoConfig,
  redactRemoteEndpoint,
  resolveRemotePaseoSpecs,
  sanitizeHostId,
} from '../../src/host/external/remoteConfig'
import type { CommandRunner } from '../../src/host/external/remoteTypes'

function savedResponse(value: unknown, code = 0) {
  return vi.fn<CommandRunner>().mockResolvedValue({ stdout: Buffer.from(JSON.stringify(value)), stderr: '', code })
}

describe('remote Paseo config', () => {
  it('cleans IDs and hashes endpoints deterministically', () => {
    expect(sanitizeHostId('  _-Build. A_2-')).toBe('BuildA_2-')
    expect(sanitizeHostId('_' + 'a'.repeat(35))).toBe('a'.repeat(32))
    expect(sanitizeHostId('_-..')).toBeUndefined()
    expect(fallbackHostId('abc')).toBe('r_ba7816bf8f01')
  })

  it.each([
    ['https://me:password@EXAMPLE.test:8443/connect?token=secret#offer=key', 'https://example.test:8443/connect'],
    ['paseo://EXAMPLE.test/path#offer=hidden', 'paseo://example.test/path'],
    ['ssh://me@host.test:2222', 'ssh://host.test:2222'],
    ['ssh://me@host.test', 'ssh://host.test'],
    ['ssh://[::1]:25', 'ssh://[::1]:25'],
    ['me@host.test#offer=hidden', 'host.test'],
    ['NODE.test:00123#offer=hidden', 'node.test:123'],
    ['[::1]:1234', '[::1]:1234'],
    ['localhost', 'localhost'],
    ['https://me:password@[incorrect]/#offer=key', 'Remote host'],
    ['me:password@', 'Remote host'],
    ['-host', 'Remote host'],
  ])('redacts %s to %s', (input, label) => {
    expect(redactRemoteEndpoint(input)).toBe(label)
  })

  it('keeps usable connection endpoints and gives the first canonical duplicate precedence', () => {
    const relay = 'https://EXAMPLE.test:443/connect#offer=keep'
    const otherRelay = 'https://example.test/connect#offer=other'
    expect(parseRemotePaseoConfig([
      '# ignored,skip@remote',
      'Build Box=' + relay + ' | ssh://builder@build.test:2222, # ignored',
      'duplicate=https://example.test/connect#offer=keep',
      'SSH=git@NODE.test,again=ssh://git@node.test:22',
      otherRelay,
    ].join('\r\n'))).toEqual([
      { id: 'BuildBox', label: 'Build Box', endpoint: relay, transport: 'relay', sshTarget: 'ssh://builder@build.test:2222', source: 'configured' },
      { id: 'SSH', label: 'SSH', endpoint: 'git@NODE.test', transport: 'ssh', source: 'configured' },
      {
        id: fallbackHostId(otherRelay),
        label: 'https://example.test/connect',
        endpoint: otherRelay,
        transport: 'relay',
        source: 'configured',
      },
    ])
  })

  it.each([
    '',
    'name=',
    '-oProxyCommand=bad',
    'label=--host',
    'label=fake host:123',
    'label=https://example.test/\u0000a',
    'label=https://example.test/\u0085a',
    'label=https://\\other',
    'https://-host',
    'https://',
    'ssh://user:pass@host',
    'ftp://host/path',
    'example',
    'host:0',
    'host:65536',
    '[:::1]:80',
    'https://a.test|ssh://good|ssh://other',
    'https://a.test|',
    'https://a.test|-flag',
    'user@host|user@other',
  ])('rejects unusable config %s', (input) => {
    expect(parseRemotePaseoConfig(input)).toEqual([])
  })

  it('accepts supported relay schemes and caps unique entries, including ID collisions', () => {
    const endpoints = ['http://node.test', 'ws://node.test', 'wss://node.test', 'paseo://NODE.test', 'node.test:6767']
    expect(parseRemotePaseoConfig(endpoints.join(','))).toHaveLength(5)
    const all = Array.from({ length: 17 }, (_, index) => 'same=host:' + (100 + index))
    const specs = parseRemotePaseoConfig(all.join(','))
    expect(specs).toHaveLength(16)
    expect(specs.slice(0, 2).map(spec => spec.id)).toEqual(['same', fallbackHostId('host:101')])
    const reserved = fallbackHostId('host:200')
    const collided = parseRemotePaseoConfig(reserved + '=other:201,host:200')
    expect(collided[1].id).toMatch(/^r_[a-f0-9]{12}$/u)
    expect(collided[1].id).not.toBe(reserved)
    expect(parseRemotePaseoConfig('ssh://u@[::1]').map(spec => spec.id)).toEqual([fallbackHostId('ssh://u@[::1]:22')])
    expect(parseRemotePaseoConfig('all=host:300,local=host:301').map(spec => spec.id))
      .toEqual([fallbackHostId('host:300'), fallbackHostId('host:301')])
  })

  it('reads enabled saved hosts and merges them behind configured hosts', async () => {
    const rows = [
      null,
      { enabled: false, connection: 'disabled:7000' },
      { label: 'Missing' },
      { connection: '-bad' },
      { connection: 'HTTPS://box.test:443', label: 'Duplicate' },
      { endpoint: 'saved:6767', label: 'Saved', serverId: 'srv_foo' },
      { url: 'https://third.test/#offer=private' },
      { endpoint: 'saved:06767' },
    ]
    const runner = savedResponse({ hosts: rows })
    const signal = new AbortController().signal
    expect(await resolveRemotePaseoSpecs('Primary=https://box.test/', true, runner, signal)).toEqual([
      { id: 'Primary', label: 'Primary', endpoint: 'https://box.test/', transport: 'relay', source: 'configured' },
      { id: 'srv_foo', label: 'Saved', endpoint: 'saved:6767', transport: 'relay', source: 'saved' },
      {
        id: fallbackHostId('https://third.test/#offer=private'),
        label: 'https://third.test/',
        endpoint: 'https://third.test/#offer=private',
        transport: 'relay',
        source: 'saved',
      },
    ])
    expect(runner).toHaveBeenCalledExactlyOnceWith('paseo', ['host', 'ls', '--json'], { timeoutMs: 8_000, signal })
    const arrayRunner = savedResponse(Array.from({ length: 17 }, (_, index) => ({ connection: 'host:' + (index + 1) })))
    expect(await discoverSavedPaseoHosts(arrayRunner)).toHaveLength(16)
  })

  it('skips saved discovery when disabled or at capacity', async () => {
    const runner = savedResponse([])
    expect(await resolveRemotePaseoSpecs('', false, runner)).toEqual([])
    const configured = Array.from({ length: 16 }, (_, index) => 'node:' + (100 + index)).join(',')
    expect(await resolveRemotePaseoSpecs(configured, true, runner)).toHaveLength(16)
    expect(runner).not.toHaveBeenCalled()
  })

  it('degrades cleanly when the command fails or yields unusable JSON', async () => {
    const unavailable = vi.fn<CommandRunner>().mockRejectedValue(new Error('absent or timed out'))
    const badJson = vi.fn<CommandRunner>().mockResolvedValue({ stdout: Buffer.from('{'), stderr: '', code: 0 })
    for (const runner of [unavailable, badJson, savedResponse([], 1), savedResponse({ hosts: false }), savedResponse(null)]) {
      expect(await discoverSavedPaseoHosts(runner)).toEqual([])
    }
    expect(await resolveRemotePaseoSpecs('server:1234', true, unavailable)).toEqual(parseRemotePaseoConfig('server:1234'))
  })

  it('stops discovery before launch and discards responses delivered after abort', async () => {
    const controller = new AbortController()
    const runner = savedResponse([{ connection: 'node:6767' }])
    controller.abort()
    expect(await discoverSavedPaseoHosts(runner, controller.signal)).toEqual([])
    expect(runner).not.toHaveBeenCalled()

    const during = new AbortController()
    runner.mockImplementationOnce(() => {
      during.abort()
      return Promise.resolve({ stdout: Buffer.from('[{"connection":"node:6767"}]'), stderr: '', code: 0 })
    })
    expect(await discoverSavedPaseoHosts(runner, during.signal)).toEqual([])
  })
})
