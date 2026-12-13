import { Buffer } from 'node:buffer'
import { timingSafeEqual } from 'node:crypto'

const P1305 = (1n << 130n) - 5n
const BIT128 = 1n << 128n
const MASK128 = BIT128 - 1n
const CONST0 = 0x61707865
const CONST1 = 0x3320646e
const CONST2 = 0x79622d32
const CONST3 = 0x6b206574

function rotl32(value: number, bits: number): number {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0
}

function quarterRound(x: Uint32Array, a: number, b: number, c: number, d: number): void {
  x[a] = (x[a] + x[b]) >>> 0
  x[d] = rotl32(x[d] ^ x[a], 16)
  x[c] = (x[c] + x[d]) >>> 0
  x[b] = rotl32(x[b] ^ x[c], 12)
  x[a] = (x[a] + x[b]) >>> 0
  x[d] = rotl32(x[d] ^ x[a], 8)
  x[c] = (x[c] + x[d]) >>> 0
  x[b] = rotl32(x[b] ^ x[c], 7)
}

function initChaChaState(key: Buffer, nonce: Buffer): Uint32Array {
  if (key.length !== 32) throw new Error('Invalid ChaCha20 key length')
  if (nonce.length !== 12) throw new Error('Invalid ChaCha20 nonce length')
  const init = new Uint32Array(16)
  init[0] = CONST0
  init[1] = CONST1
  init[2] = CONST2
  init[3] = CONST3
  for (let i = 0; i < 8; i++) init[4 + i] = key.readUInt32LE(i * 4)
  init[13] = nonce.readUInt32LE(0)
  init[14] = nonce.readUInt32LE(4)
  init[15] = nonce.readUInt32LE(8)
  return init
}

function chacha20Block(init: Uint32Array, x: Uint32Array, counter: number, out: Buffer): void {
  init[12] = counter >>> 0
  x.set(init)
  for (let round = 0; round < 10; round++) {
    quarterRound(x, 0, 4, 8, 12)
    quarterRound(x, 1, 5, 9, 13)
    quarterRound(x, 2, 6, 10, 14)
    quarterRound(x, 3, 7, 11, 15)
    quarterRound(x, 0, 5, 10, 15)
    quarterRound(x, 1, 6, 11, 12)
    quarterRound(x, 2, 7, 8, 13)
    quarterRound(x, 3, 4, 9, 14)
  }
  for (let i = 0; i < 16; i++) out.writeUInt32LE((x[i] + init[i]) >>> 0, i * 4)
}

function chacha20Xor(init: Uint32Array, x: Uint32Array, block: Buffer, input: Buffer): Buffer {
  const out = Buffer.allocUnsafe(input.length)
  let blockCounter = 1
  for (let offset = 0; offset < input.length; offset += 64) {
    chacha20Block(init, x, blockCounter, block)
    blockCounter = (blockCounter + 1) >>> 0
    const end = Math.min(64, input.length - offset)
    for (let i = 0; i < end; i++) out[offset + i] = input[offset + i] ^ block[i]
  }
  return out
}

function readLe128(buf: Buffer, offset: number): bigint {
  return buf.readBigUInt64LE(offset) | (buf.readBigUInt64LE(offset + 8) << 64n)
}

function poly1305Tag(otk: Buffer, aad: Buffer, ciphertext: Buffer): Buffer {
  const rBytes = Buffer.from(otk.subarray(0, 16))
  rBytes[3] &= 15
  rBytes[7] &= 15
  rBytes[11] &= 15
  rBytes[15] &= 15
  rBytes[4] &= 252
  rBytes[8] &= 252
  rBytes[12] &= 252
  const r = readLe128(rBytes, 0)
  const s = readLe128(otk, 16)
  rBytes.fill(0)

  let acc = 0n
  const feedAligned = (data: Buffer) => {
    for (let offset = 0; offset < data.length; offset += 16) {
      acc = ((acc + (readLe128(data, offset) | BIT128)) * r) % P1305
    }
  }
  const feedPadded = (data: Buffer) => {
    const rem = data.length & 15
    const full = data.length - rem
    if (full > 0) feedAligned(data.subarray(0, full))
    if (rem > 0) {
      const tail = Buffer.alloc(16)
      data.copy(tail, 0, full)
      feedAligned(tail)
    }
  }

  feedPadded(aad)
  feedPadded(ciphertext)
  const lengths = Buffer.alloc(16)
  lengths.writeBigUInt64LE(BigInt(aad.length), 0)
  lengths.writeBigUInt64LE(BigInt(ciphertext.length), 8)
  feedAligned(lengths)

  const tagVal = (acc + s) & MASK128
  const tag = Buffer.allocUnsafe(16)
  tag.writeBigUInt64LE(tagVal & 0xffff_ffff_ffff_ffffn, 0)
  tag.writeBigUInt64LE(tagVal >> 64n, 8)
  return tag
}

export function chacha20Poly1305Encrypt(key: Buffer, nonce: Buffer, ad: Buffer, plaintext: Buffer): Buffer {
  const init = initChaChaState(key, nonce)
  const x = new Uint32Array(16)
  const block = Buffer.allocUnsafe(64)
  try {
    chacha20Block(init, x, 0, block)
    const otk = Buffer.from(block.subarray(0, 32))
    try {
      const ciphertext = chacha20Xor(init, x, block, plaintext)
      const tag = poly1305Tag(otk, ad, ciphertext)
      return Buffer.concat([ciphertext, tag])
    } finally {
      otk.fill(0)
    }
  } finally {
    init.fill(0)
    x.fill(0)
    block.fill(0)
  }
}

export function chacha20Poly1305Decrypt(key: Buffer, nonce: Buffer, ad: Buffer, ciphertextWithTag: Buffer): Buffer {
  if (ciphertextWithTag.length < 16) throw new Error('Ciphertext too short')
  const init = initChaChaState(key, nonce)
  const x = new Uint32Array(16)
  const block = Buffer.allocUnsafe(64)
  try {
    chacha20Block(init, x, 0, block)
    const otk = Buffer.from(block.subarray(0, 32))
    try {
      const ciphertext = ciphertextWithTag.subarray(0, ciphertextWithTag.length - 16)
      const receivedTag = ciphertextWithTag.subarray(ciphertextWithTag.length - 16)
      const expectedTag = poly1305Tag(otk, ad, ciphertext)
      if (!timingSafeEqual(expectedTag, receivedTag)) throw new Error('Authentication failed')
      return chacha20Xor(init, x, block, ciphertext)
    } finally {
      otk.fill(0)
    }
  } finally {
    init.fill(0)
    x.fill(0)
    block.fill(0)
  }
}
