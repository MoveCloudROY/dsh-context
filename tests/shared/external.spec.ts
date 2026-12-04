import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  formatExternalSessionId,
  isExternalSessionId,
  isRemoteHostId,
  parseExternalSessionId,
  remoteHostIdOf,
  scopeExternalSessionId,
  unscopeExternalSessionId,
  type ExternalSourceKind,
} from '../../src/shared/external'

const INVALID_ID = { name: 'TypeError', message: 'Invalid external session id' }

describe('external session ids', () => {
  test('round trips each registered source and safe native id punctuation', () => {
    const sources: ExternalSourceKind[] = ['claude', 'codex', 'antigravity', 'paseo']
    for (const source of sources) {
      const nativeId = 'Agent_01.v2-a'
      const id = formatExternalSessionId(source, nativeId)
      assert.equal(id, `ext:${source}:${nativeId}`)
      assert.deepEqual(parseExternalSessionId(id), { source, nativeId })
      assert.equal(isExternalSessionId(id), true)
      assert.equal(remoteHostIdOf(id), undefined)

      const hostId = 'Build_01-west'
      const remoteId = formatExternalSessionId(source, nativeId, hostId)
      assert.equal(remoteId, `ext:${source}@${hostId}:${nativeId}`)
      assert.deepEqual(parseExternalSessionId(remoteId), { source, nativeId, hostId })
      assert.equal(isExternalSessionId(remoteId), true)
      assert.equal(remoteHostIdOf(remoteId), hostId)
    }
    assert.equal(isExternalSessionId(`ext:codex:${'a'.repeat(256)}`), true)
    assert.equal(isExternalSessionId(`ext:codex@0:-${'a'.repeat(255)}`), true)
  })

  test('rejects invalid namespaces, path syntax, controls and unbounded identifiers', () => {
    for (const id of [
      null, undefined, 0, {}, 'native', 'xt:codex:one', 'ext:dsh:one', 'ext:other:one', 'ext::one', 'ext:codex:',
      'ext:codex:../out', 'ext:codex:a..b', 'ext:codex:a/b', 'ext:codex:a\\b', 'ext:codex:a:b', 'ext:codex:%2e%2e',
      'ext:codex:one\n', 'ext:codex:one\r', 'ext:codex:one\u2028', 'ext:codex:one\u2029',
      'ext:codex:one\u0000', 'ext:codex:one\u007f', 'ext:codex:one two', `ext:codex:${'a'.repeat(257)}`,
      'ext:dsh@host:one', 'ext:codex@host:', 'ext:codex@host:a..b', 'ext:codex@host:../out',
      'ext:codex@host:one\n', 'ext:codex@host:one@two', `ext:codex@host:${'a'.repeat(257)}`,
    ]) {
      assert.equal(parseExternalSessionId(id), null)
      assert.equal(isExternalSessionId(id), false)
      assert.equal(remoteHostIdOf(id), undefined)
    }
  })

  test('validates host IDs in isolation and in session IDs', () => {
    for (const hostId of ['A', '0', `a${'_-'.repeat(15)}Z`]) {
      assert.equal(isRemoteHostId(hostId), true)
      assert.equal(remoteHostIdOf(`ext:codex@${hostId}:agent`), hostId)
    }
    for (const hostId of [
      '', '-a', '_a', 'host.local', '..', 'a/b', 'a\\b', 'a:b', 'a@b', 'a b', 'a%20b', '\u00e9',
      'a\n', 'a\r', 'a\t', 'a\u2028', 'a\u2029', 'a\u0000', `a${'1'.repeat(32)}`,
    ]) {
      assert.equal(isRemoteHostId(hostId), false)
      assert.equal(isExternalSessionId(`ext:codex@${hostId}:agent`), false)
    }
    for (const hostId of [undefined, null, 1, ['host']]) assert.equal(isRemoteHostId(hostId), false)
  })

  test('rejects invalid formatter arguments without coercion or delimiter injection', () => {
    for (const args of [
      ['dsh', 'agent'], ['codex@host', 'agent'], ['codex', '../private'], ['codex', 'agent', ''],
      ['codex', 'agent', 'host.local'], [['codex'], 'agent'], ['codex', 1], ['codex', 'agent', ['host']],
    ]) {
      assert.throws(() => Reflect.apply(formatExternalSessionId, undefined, args), INVALID_ID)
    }
  })

  test('scopes and re-scopes IDs and restores the original local ID', () => {
    const local = 'ext:claude:_agent.v2'
    const first = scopeExternalSessionId(local, 'host-1')
    assert.equal(first, 'ext:claude@host-1:_agent.v2')
    const second = scopeExternalSessionId(first, 'host-2')
    assert.equal(second, 'ext:claude@host-2:_agent.v2')
    assert.equal(unscopeExternalSessionId(first), local)
    assert.equal(unscopeExternalSessionId(second), local)
    assert.equal(unscopeExternalSessionId(local), local)
  })

  test('rejects invalid inputs when scoping and unscoping', () => {
    const invalid = 'ext:codex@bad.host:agent'
    assert.throws(() => scopeExternalSessionId(invalid, 'host'), INVALID_ID)
    assert.throws(() => scopeExternalSessionId('ext:codex:agent', '-host'), INVALID_ID)
    assert.throws(() => Reflect.apply(scopeExternalSessionId, undefined, ['ext:codex:agent']), INVALID_ID)
    assert.throws(() => unscopeExternalSessionId(invalid), INVALID_ID)
  })
})
