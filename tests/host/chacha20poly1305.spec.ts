import { Buffer } from 'node:buffer'
import { createCipheriv, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { chacha20Poly1305Decrypt, chacha20Poly1305Encrypt } from '../../src/host/external/chacha20poly1305'

describe('RFC 8439 ChaCha20-Poly1305', () => {
  it('matches the RFC 8439 section 2.8.2 test vector byte-for-byte', () => {
    const key = Buffer.from('808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f', 'hex')
    const nonce = Buffer.from('070000004041424344454647', 'hex')
    const aad = Buffer.from('50515253c0c1c2c3c4c5c6c7', 'hex')
    const plaintext = Buffer.from(
      '4c616469657320616e642047656e746c656d656e206f662074686520636c6173'
      + '73206f66202739393a204966204920636f756c64206f6666657220796f75206f'
      + '6e6c79206f6e652074697020666f7220746865206675747572652c2073756e73'
      + '637265656e20776f756c642062652069742e',
      'hex',
    )
    const expectedCiphertext = Buffer.from(
      'd31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d6'
      + '3dbea45e8ca9671282fafb69da92728b1a71de0a9e060b2905d6a5b67ecd3b36'
      + '92ddbd7f2d778b8c9803aee328091b58fab324e4fad675945585808b4831d7bc'
      + '3ff4def08e4b7a9de576d26586cec64b6116',
      'hex',
    )
    const expectedTag = Buffer.from('1ae10b594f09e26a7e902ecbd0600691', 'hex')

    const sealed = chacha20Poly1305Encrypt(key, nonce, aad, plaintext)
    expect(sealed.subarray(0, plaintext.length)).toEqual(expectedCiphertext)
    expect(sealed.subarray(plaintext.length)).toEqual(expectedTag)
    expect(chacha20Poly1305Decrypt(key, nonce, aad, sealed)).toEqual(plaintext)

    const tampered = Buffer.from(sealed)
    tampered[tampered.length - 1] ^= 0x01
    expect(() => chacha20Poly1305Decrypt(key, nonce, aad, tampered)).toThrow('Authentication failed')
    expect(() => chacha20Poly1305Encrypt(Buffer.alloc(16), nonce, aad, plaintext)).toThrow('Invalid ChaCha20 key length')
    expect(() => chacha20Poly1305Encrypt(key, Buffer.alloc(8), aad, plaintext)).toThrow('Invalid ChaCha20 nonce length')
    expect(() => chacha20Poly1305Decrypt(key, nonce, aad, Buffer.alloc(15))).toThrow('Ciphertext too short')
  })

  it.each([
    [0, 0],
    [0, 1],
    [15, 16],
    [16, 17],
    [32, 64],
    [33, 65],
    [100, 200],
  ])('matches node:crypto for aad=%i bytes and plaintext=%i bytes', (aadLen, ptLen) => {
    const key = randomBytes(32)
    const nonce = randomBytes(12)
    const aad = randomBytes(aadLen)
    const plaintext = randomBytes(ptLen)

    const cipher = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 })
    if (aad.length > 0) cipher.setAAD(aad)
    const expected = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])

    const sealed = chacha20Poly1305Encrypt(key, nonce, aad, plaintext)
    expect(sealed).toEqual(expected)
    expect(chacha20Poly1305Decrypt(key, nonce, aad, sealed)).toEqual(plaintext)
  })
})
