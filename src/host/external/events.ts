import type { CanonicalEvent } from './types'

export function nativeEventOf(event: CanonicalEvent) {
  const { seq, timestamp, type, data, surfaceOp, sourceEventSeqs, ignorable } = event
  return {
    seq,
    time: timestamp,
    type,
    data,
    ...(surfaceOp === undefined ? {} : { surfaceOp }),
    ...(sourceEventSeqs === undefined ? {} : { sourceEventSeqs }),
    ...(ignorable === undefined ? {} : { ignorable }),
  }
}
