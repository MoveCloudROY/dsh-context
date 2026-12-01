import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { formatExternalSessionId, isExternalSessionId, parseExternalSessionId, type ExternalSourceKind } from '../../src/shared/external'

describe('external session ids', () => {
  test('round trips each registered source and safe native id punctuation', () => {
    const sources: ExternalSourceKind[] = ['claude', 'codex', 'antigravity', 'paseo']
    for (const source of sources) {
      const nativeId = 'Agent_01.v2-a'
      const id = formatExternalSessionId(source, nativeId)
      assert.equal(id, `ext:${source}:${nativeId}`)
      assert.deepEqual(parseExternalSessionId(id), { source, nativeId })
      assert.equal(isExternalSessionId(id), true)
    }
    assert.equal(isExternalSessionId(`ext:codex:${'a'.repeat(256)}`), true)
  })

  test('rejects invalid namespaces, path syntax, controls and unbounded identifiers', () => {
    for (const id of [
      null, undefined, 0, {}, 'native', 'xt:codex:one', 'ext:dsh:one', 'ext:other:one', 'ext::one', 'ext:codex:',
      'ext:codex:../out', 'ext:codex:a..b', 'ext:codex:a/b', 'ext:codex:a\\b', 'ext:codex:a:b', 'ext:codex:%2e%2e',
      'ext:codex:one\n', 'ext:codex:one\r', 'ext:codex:one\u2028', 'ext:codex:one\u2029',
      'ext:codex:one\u0000', 'ext:codex:one\u007f', 'ext:codex:one two', `ext:codex:${'a'.repeat(257)}`,
    ]) {
      assert.equal(parseExternalSessionId(id), null)
      assert.equal(isExternalSessionId(id), false)
    }
    assert.throws(() => formatExternalSessionId('codex', '../private'), TypeError)
  })
})
