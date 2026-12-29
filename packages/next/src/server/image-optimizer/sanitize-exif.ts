import { scheduler } from 'node:timers/promises'
import * as zlib from 'zlib'

const crcTable = new Uint32Array(256)
for (let i = 0; i < crcTable.length; i++) {
  let crc = i
  for (let bit = 0; bit < 8; bit++) {
    crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  crcTable[i] = crc
}

// Node 20 does not expose zlib.crc32.
function crc32(buffer: Buffer): number {
  if (zlib.crc32) return zlib.crc32(buffer)
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i++) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ buffer[i]) & 0xff]
  }
  return (crc ^ 0xffffffff) >>> 0
}

// EXIF sub-IFD cycles can stall libexif before sharp's timeout starts
// (GHSA-9gj6-8569-mff3). Rebuild each block with only Orientation: editing
// pointer tags in place can redirect overlapping IFDs to unvisited cycles.
const TAG_ORIENTATION = 0x0112
const TIFF_TYPE_BYTE = 1
const TIFF_TYPE_SHORT = 3
const TIFF_TYPE_LONG = 4
const TIFF_TYPE_SBYTE = 6
const TIFF_TYPE_SSHORT = 8
const TIFF_TYPE_SLONG = 9
const TIFF_MAGIC = 0x2a
const TIFF_HEADER_SIZE = 8
const IFD_ENTRY_SIZE = 12
// A real IFD0 has a handful of entries; cap the Orientation scan so a crafted
// huge entry count cannot turn it into a long loop.
const MAX_ENTRIES_SCANNED = 8192

/**
 * Read IFD0's Orientation value (1-8) from the classic TIFF block at
 * `buf[start, start+size)`, without recursing into any sub-IFD. Bounded and
 * read-only; returns undefined when it is absent or implausible.
 */
function readOrientation(
  buf: Buffer,
  start: number,
  size: number,
  littleEndian: boolean
): number | undefined {
  const rdU8 = (offset: number) => buf.readUInt8(start + offset)
  const rdU16 = (offset: number) =>
    littleEndian
      ? buf.readUInt16LE(start + offset)
      : buf.readUInt16BE(start + offset)
  const rdU32 = (offset: number) =>
    littleEndian
      ? buf.readUInt32LE(start + offset)
      : buf.readUInt32BE(start + offset)
  const ifd0 = rdU32(4)
  if (ifd0 + 2 > size) {
    return undefined
  }
  let count = rdU16(ifd0)
  const maxFit = Math.floor((size - ifd0 - 2) / IFD_ENTRY_SIZE)
  if (count > maxFit) {
    count = maxFit
  }
  if (count > MAX_ENTRIES_SCANNED) {
    count = MAX_ENTRIES_SCANNED
  }
  for (let i = 0; i < count; i++) {
    const entry = ifd0 + 2 + i * IFD_ENTRY_SIZE
    if (rdU16(entry) === TAG_ORIENTATION) {
      const type = rdU16(entry + 2)
      const valueCount = rdU32(entry + 4)
      let valueSize: number
      let readValue: (offset: number) => number
      // Read signed variants at the same width. Orientation is 1..8, so a
      // negative signed value becomes a large unsigned value and fails below.
      if (type === TIFF_TYPE_BYTE || type === TIFF_TYPE_SBYTE) {
        valueSize = 1
        readValue = rdU8
      } else if (type === TIFF_TYPE_SHORT || type === TIFF_TYPE_SSHORT) {
        valueSize = 2
        readValue = rdU16
      } else if (type === TIFF_TYPE_LONG || type === TIFF_TYPE_SLONG) {
        valueSize = 4
        readValue = rdU32
      } else {
        return undefined
      }
      if (valueCount === 0) {
        return undefined
      }
      const valueBytes = valueCount * valueSize
      // A value larger than the 4-byte entry field lives at an offset from the
      // start of the TIFF block. Orientation is normally one inline SHORT.
      const valueOffset = valueBytes <= 4 ? entry + 8 : rdU32(entry + 8)
      // libvips ignores the value unless the entire declared array is present.
      if (valueOffset + valueBytes > size) {
        return undefined
      }
      const value = readValue(valueOffset)
      return value >= 1 && value <= 8 ? value : undefined
    }
  }
  return undefined
}

/**
 * Replace the TIFF/EXIF block occupying `buf[start, end)` with a fresh, minimal
 * little-endian TIFF carrying only its Orientation value, zeroing the rest.
 * Returns true if the block was rewritten. Never reads or writes outside
 * `[start, end)`; leaves non-classic-TIFF blocks (e.g. BigTIFF, which libexif
 * rejects) untouched.
 */
function rewriteTiffBlock(buf: Buffer, start: number, end: number): boolean {
  const size = end - start
  if (size < TIFF_HEADER_SIZE) {
    return false
  }
  let littleEndian: boolean
  if (buf[start] === 0x49 && buf[start + 1] === 0x49) {
    littleEndian = true // "II"
  } else if (buf[start] === 0x4d && buf[start + 1] === 0x4d) {
    littleEndian = false // "MM"
  } else {
    return false
  }
  const magic = littleEndian
    ? buf.readUInt16LE(start + 2)
    : buf.readUInt16BE(start + 2)
  if (magic !== TIFF_MAGIC) {
    return false // not classic TIFF (e.g. BigTIFF 0x2b), which libexif rejects
  }

  // libvips accepts an IFD that ends after its last entry.
  const orientation =
    size >= TIFF_HEADER_SIZE + 2 + IFD_ENTRY_SIZE
      ? readOrientation(buf, start, size, littleEndian)
      : undefined

  // A clean little-endian TIFF: 8-byte header + a single-entry IFD0.
  buf.writeUInt16LE(0x4949, start) // "II"
  buf.writeUInt16LE(TIFF_MAGIC, start + 2)
  buf.writeUInt32LE(TIFF_HEADER_SIZE, start + 4)
  const ifd0 = start + TIFF_HEADER_SIZE
  if (ifd0 < end) {
    buf.fill(0, ifd0, end)
  }
  if (orientation !== undefined) {
    buf.writeUInt16LE(1, ifd0) // one entry
    buf.writeUInt16LE(TAG_ORIENTATION, ifd0 + 2)
    buf.writeUInt16LE(TIFF_TYPE_SHORT, ifd0 + 4)
    buf.writeUInt32LE(1, ifd0 + 6)
    buf.writeUInt16LE(orientation, ifd0 + 10) // SHORT value
  }
  return true
}

// "Exif\0\0", the header that precedes the TIFF block in a JPEG APP1 segment
// (and, optionally, in a WebP EXIF chunk).
function hasExifHeader(buf: Buffer, at: number, end: number): boolean {
  return (
    end - at >= 6 &&
    buf[at] === 0x45 &&
    buf[at + 1] === 0x78 &&
    buf[at + 2] === 0x69 &&
    buf[at + 3] === 0x66 &&
    buf[at + 4] === 0 &&
    buf[at + 5] === 0
  )
}

const fourCC = (s: string) => Buffer.from(s, 'latin1').readUInt32BE(0)
const PNG_EXIF = fourCC('eXIf')
const PNG_IEND = fourCC('IEND')
const RIFF = fourCC('RIFF')
const WEBP = fourCC('WEBP')
const WEBP_EXIF = fourCC('EXIF')
const WEBP_ANMF = fourCC('ANMF')
const ANMF_HEADER_SIZE = 16
const FTYP = fourCC('ftyp')
const MINI = fourCC('mini')
const META = fourCC('meta')
const IINF = fourCC('iinf')
const INFE = fourCC('infe')
// A real HEIF has a few hundred boxes at most; cap the walk so a crafted file
// cannot turn it into a long loop.
const MAX_HEIF_BOXES_SCANNED = 8192

const JPEG_APP1 = 0xe1
const JPEG_SOS = 0xda
const JPEG_EOI = 0xd9
const JPEG_SCAN_CHUNK_SIZE = 256 * 1024

// Markers that carry no length field (RSTn, TEM, SOI).
function isParameterlessMarker(marker: number): boolean {
  return marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)
}

async function sanitizeJpeg(buf: Buffer): Promise<void> {
  // Walk the markers between SOI and the first SOS the way libjpeg's marker
  // reader does (jdmarker.c), so that every APP1 segment it would hand to
  // libvips is visited here too:
  // - bytes that are not part of a marker are skipped, and any run of 0xFF
  //   fill bytes may precede a marker code;
  // - RSTn, TEM and SOI have no length field;
  // - a length field below 2 has no payload, and parsing resumes right after
  //   it.
  const n = buf.length
  let i = 2
  let inMarkerPrefix = false
  while (i < n) {
    const scanEnd = Math.min(i + JPEG_SCAN_CHUNK_SIZE, n)
    while (i < scanEnd) {
      if (!inMarkerPrefix && buf[i] !== 0xff) {
        const next = buf.subarray(i, scanEnd).indexOf(0xff)
        if (next === -1) {
          i = scanEnd
          break
        }
        i += next
      }
      while (i < scanEnd && buf[i] === 0xff) {
        i++
      }
      if (i === scanEnd) {
        inMarkerPrefix = true
        break
      }
      inMarkerPrefix = false
      const marker = buf[i++]
      if (marker === 0x00) {
        continue // stuffed zero, not a marker
      }
      if (marker === JPEG_SOS || marker === JPEG_EOI) {
        return // libvips reads metadata only from the header before the scan
      }
      if (isParameterlessMarker(marker)) {
        continue
      }
      if (i + 2 > n) {
        return
      }
      const length = (buf[i] << 8) | buf[i + 1]
      const segmentEnd = Math.min(i + Math.max(length, 2), n)
      const payloadStart = i + 2
      if (
        marker === JPEG_APP1 &&
        hasExifHeader(buf, payloadStart, segmentEnd)
      ) {
        rewriteTiffBlock(buf, payloadStart + 6, segmentEnd)
      }
      i = segmentEnd
    }
    if (i < n) {
      // Node's scheduler yields even when Next.js is capturing setImmediate.
      await scheduler.yield()
    }
  }
}

function sanitizePng(buf: Buffer): void {
  // Walk chunks after the 8-byte signature: length(4) type(4) data crc(4).
  let i = 8
  while (i + 12 <= buf.length) {
    const dataStart = i + 8
    const dataEnd = dataStart + buf.readUInt32BE(i)
    if (dataEnd + 4 > buf.length) {
      break // truncated chunk
    }
    const type = buf.readUInt32BE(i + 4)
    if (type === PNG_EXIF && rewriteTiffBlock(buf, dataStart, dataEnd)) {
      const crc = crc32(buf.subarray(i + 4, dataEnd)) >>> 0
      buf.writeUInt32BE(crc, dataEnd)
    }
    if (type === PNG_IEND) {
      break
    }
    i = dataEnd + 4
  }
}

function sanitizeWebp(buf: Buffer): void {
  if (buf.readUInt32BE(8) !== WEBP) {
    return
  }
  // Walk RIFF chunks after the 12-byte header: fourCC(4) size(4) data pad?
  let i = 12
  while (i + 8 <= buf.length) {
    const type = buf.readUInt32BE(i)
    const size = buf.readUInt32LE(i + 4)
    const dataStart = i + 8
    const dataEnd = dataStart + size
    if (dataEnd > buf.length) {
      break // truncated chunk
    }
    if (type === WEBP_EXIF) {
      // The chunk payload is a TIFF block, sometimes with an "Exif\0\0" prefix.
      const tiffStart = hasExifHeader(buf, dataStart, dataEnd)
        ? dataStart + 6
        : dataStart
      rewriteTiffBlock(buf, tiffStart, dataEnd)
    }
    // libwebp's demuxer reads an ANMF frame's sub-chunks in line with the
    // top-level ones, so walk into the frame rather than over it. Every other
    // chunk is padded to an even size.
    i =
      type === WEBP_ANMF && size >= ANMF_HEADER_SIZE
        ? dataStart + ANMF_HEADER_SIZE
        : dataEnd + (size & 1)
  }
}

// libvips hands an item to libexif when its type is "exif" in any letter case.
function isExifItemType(buf: Buffer, at: number): boolean {
  return (
    at + 4 <= buf.length &&
    (buf[at] | 0x20) === 0x65 &&
    (buf[at + 1] | 0x20) === 0x78 &&
    (buf[at + 2] | 0x20) === 0x69 &&
    (buf[at + 3] | 0x20) === 0x66
  )
}

/**
 * Call `visit` with the type, payload offset and end of each ISOBMFF box in
 * `buf[start, end)`, stepping from box to box the way libheif does: size(4)
 * type(4), where a size of 1 is followed by a 64-bit size and a size of 0 runs
 * to `end`. Returns false if `visit` does, or once `budget` boxes were seen.
 */
function walkBoxes(
  buf: Buffer,
  start: number,
  end: number,
  budget: { boxes: number },
  visit: (type: number, payload: number, end: number) => boolean
): boolean {
  let i = start
  while (i + 8 <= end) {
    if (--budget.boxes < 0) {
      return false
    }
    let size = buf.readUInt32BE(i)
    let payload = i + 8
    if (size === 1) {
      if (i + 16 > end) {
        break
      }
      size = buf.readUInt32BE(i + 8) * 0x100000000 + buf.readUInt32BE(i + 12)
      payload = i + 16
    }
    const boxEnd = size === 0 ? end : Math.min(i + size, end)
    if (!visit(buf.readUInt32BE(i + 4), payload, boxEnd)) {
      return false
    }
    if (size === 0) {
      break
    }
    i += size
  }
  return true
}

/**
 * Stop the HEIF/AVIF in `buf` from carrying an EXIF item to libexif. HEIF
 * orientation comes from the irot/imir properties rather than from EXIF, so
 * the item is dropped instead of rebuilt. Returns false when the file cannot
 * be made safe.
 */
function sanitizeHeif(buf: Buffer): boolean {
  const budget = { boxes: MAX_HEIF_BOXES_SCANNED }

  // infe: version and flags (4), an item ID that is 16-bit in version 2 and
  // 32-bit in version 3, a protection index (2), then the item type.
  const visitItemEntry = (type: number, payload: number) => {
    if (type === INFE) {
      for (const typeAt of [payload + 8, payload + 10]) {
        if (isExifItemType(buf, typeAt)) {
          buf.fill(0, typeAt, typeAt + 4)
        }
      }
    }
    return true
  }

  // iinf: version and flags (4), an entry count that is 16-bit in version 0
  // and 32-bit after, then one infe box for each item.
  const visitMetaChild = (type: number, payload: number, end: number) => {
    if (type !== IINF) {
      return true
    }
    const entries = payload + (buf[payload] === 0 ? 6 : 8)
    return walkBoxes(buf, entries, end, budget, visitItemEntry)
  }

  const visitFileBox = (type: number, payload: number, end: number) => {
    if (type === MINI) {
      // libheif expands a mini box into items in memory, including an EXIF
      // item that no infe box declares.
      return false
    }
    if (type !== META) {
      return true
    }
    // meta: version and flags (4), then its child boxes.
    return walkBoxes(buf, payload + 4, end, budget, visitMetaChild)
  }

  return walkBoxes(buf, 0, buf.length, budget, visitFileBox)
}

/**
 * Neutralize any EXIF IFD cycle in a JPEG/PNG/WebP/AVIF buffer before it
 * reaches sharp, preserving the image's Orientation. Mutates `buffer` in
 * place. Runs in time linear in the buffer size. Safe on non-image, truncated,
 * or malformed input: it does nothing rather than throwing. An AVIF that
 * cannot be made safe is left undecodable.
 */
export async function sanitizeExif(buffer: Buffer): Promise<void> {
  try {
    if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
      await sanitizeJpeg(buffer)
    } else if (
      buffer.length >= 8 &&
      buffer.readUInt32BE(0) === 0x89504e47 &&
      buffer.readUInt32BE(4) === 0x0d0a1a0a
    ) {
      sanitizePng(buffer)
    } else if (buffer.length >= 12 && buffer.readUInt32BE(0) === RIFF) {
      sanitizeWebp(buffer)
    } else if (buffer.length >= 12 && buffer.readUInt32BE(4) === FTYP) {
      if (!sanitizeHeif(buffer)) {
        // Neither libvips nor libheif reads a file that lacks its ftyp box.
        buffer.fill(0, 4, 8)
      }
    }
  } catch {
    // Malformed metadata must not prevent image optimization.
  }
}
