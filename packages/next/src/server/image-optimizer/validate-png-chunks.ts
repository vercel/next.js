import { ImageError } from './image-error'

// The decoder handles every chunk ahead of the image data. Ordinary PNGs keep
// a handful there, but can split IDAT into thousands of chunks and carry
// padding after IEND, so those are not counted.
const MAX_PNG_CHUNKS_BEFORE_IDAT = 1_000
const MAX_APNG_SCAN_CHUNKS = 100_000
const PNG_CHUNK_HEADER_BYTES = 8 // Length and type.
const PNG_CHUNK_OVERHEAD = 12 // Length, type, and CRC.
const ACTL = 0x6163544c
const FCTL = 0x6663544c
const IDAT = 0x49444154
const FDAT = 0x66644154

export function validatePngChunks(buffer: Buffer): void {
  let offset = 8 // Skip the PNG signature.
  let hasActl = false
  let hasIdat = false
  let sawFdat = false
  let previousType: number | undefined
  for (
    let chunks = 0;
    offset + PNG_CHUNK_HEADER_BYTES <= buffer.length;
    chunks++
  ) {
    const nextOffset = offset + buffer.readUInt32BE(offset) + PNG_CHUNK_OVERHEAD
    const type = buffer.readUInt32BE(offset + 4)
    // The bundled is-animated detector requires frame control before IDAT.
    const stopsAtIdat =
      type === IDAT &&
      (!hasActl || (previousType !== FCTL && previousType !== IDAT))

    if (!hasIdat) {
      if (nextOffset > buffer.length) {
        return
      }
      if (type === IDAT) {
        if (stopsAtIdat || sawFdat) {
          return
        }
        hasIdat = true
      }
    }

    const maxChunks = hasIdat
      ? MAX_APNG_SCAN_CHUNKS
      : MAX_PNG_CHUNKS_BEFORE_IDAT
    if (chunks === maxChunks) {
      throw new ImageError(400, 'Invalid PNG: too many chunks')
    }
    if (hasIdat && (stopsAtIdat || type === FDAT)) {
      return
    }

    // The decoder needs the pre-IDAT limit even if an early fdAT ends detection.
    sawFdat ||= type === FDAT
    hasActl ||= type === ACTL
    previousType = type
    offset = nextOffset
  }
}
