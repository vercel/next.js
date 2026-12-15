import assert from 'node:assert'
import * as zlib from 'zlib'
import { createRequire } from 'node:module'
import { sanitizeExif } from 'next/dist/server/image-optimizer/sanitize-exif'
import { canDecodeAvif, imageOptimizer } from 'next/dist/server/image-optimizer'

const nextConfig = {
  experimental: {
    imgOptConcurrency: null,
    imgOptMaxInputPixels: 268_402_689,
    imgOptSequentialRead: null,
    imgOptTimeoutInSeconds: 7,
  },
  images: { dangerouslyAllowSVG: false, minimumCacheTTL: 60 },
}

// The image optimizer only decodes AVIF input when the installed sharp bundles
// a libheif it can use. Otherwise it keeps sharp's AVIF loader blocked and
// passes AVIF through without handing it to sharp.
const avifDecodes = canDecodeAvif(null)
const itWhenAvifDecodes = avifDecodes ? it : it.skip

function crc32(buffer: Buffer): number {
  if (zlib.crc32) return zlib.crc32(buffer)
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

const EXIF_IFD_POINTER = 0x8769
const GPS_IFD_POINTER = 0x8825
const ORIENTATION = 0x0112
const IFD_ENTRY_SIZE = 12
const TYPE_BYTE = 1
const TYPE_LONG = 4
const TYPE_SHORT = 3
const TYPE_SBYTE = 6
const TYPE_SSHORT = 8
const TYPE_SLONG = 9

function entry(
  buf: Buffer,
  at: number,
  tag: number,
  type: number,
  value: number,
  littleEndian = true
) {
  if (littleEndian) {
    buf.writeUInt16LE(tag, at)
    buf.writeUInt16LE(type, at + 2)
    buf.writeUInt32LE(1, at + 4)
    if (type === TYPE_BYTE || type === TYPE_SBYTE) {
      buf.writeUInt8(value, at + 8)
    } else if (type === TYPE_SHORT || type === TYPE_SSHORT) {
      buf.writeUInt16LE(value, at + 8)
    } else {
      buf.writeUInt32LE(value, at + 8)
    }
  } else {
    buf.writeUInt16BE(tag, at)
    buf.writeUInt16BE(type, at + 2)
    buf.writeUInt32BE(1, at + 4)
    // Multi-byte values are left-aligned in the 4-byte value field.
    if (type === TYPE_BYTE || type === TYPE_SBYTE) {
      buf.writeUInt8(value, at + 8)
    } else if (type === TYPE_SHORT || type === TYPE_SSHORT) {
      buf.writeUInt16BE(value, at + 8)
    } else {
      buf.writeUInt32BE(value, at + 8)
    }
  }
}

function buildOrientationTiff(
  type: number,
  littleEndian: boolean,
  hasNextIfd = true
): Buffer {
  const tiff = Buffer.alloc(8 + 2 + IFD_ENTRY_SIZE + (hasNextIfd ? 4 : 0))
  const w16 = (b: Buffer, o: number, v: number) =>
    littleEndian ? b.writeUInt16LE(v, o) : b.writeUInt16BE(v, o)
  const w32 = (b: Buffer, o: number, v: number) =>
    littleEndian ? b.writeUInt32LE(v, o) : b.writeUInt32BE(v, o)
  tiff.write(littleEndian ? 'II' : 'MM', 0, 'latin1')
  w16(tiff, 2, 0x2a)
  w32(tiff, 4, 8)
  w16(tiff, 8, 1)
  entry(tiff, 10, ORIENTATION, type, 6, littleEndian)
  return tiff
}

function buildTruncatedOrientationTiff(littleEndian: boolean): Buffer {
  // The LONG entry declares two values at offset 26, but only one is present.
  const tiff = Buffer.alloc(8 + 2 + IFD_ENTRY_SIZE + 4 + 4)
  const w16 = (b: Buffer, o: number, v: number) =>
    littleEndian ? b.writeUInt16LE(v, o) : b.writeUInt16BE(v, o)
  const w32 = (b: Buffer, o: number, v: number) =>
    littleEndian ? b.writeUInt32LE(v, o) : b.writeUInt32BE(v, o)
  tiff.write(littleEndian ? 'II' : 'MM', 0, 'latin1')
  w16(tiff, 2, 0x2a)
  w32(tiff, 4, 8)
  w16(tiff, 8, 1)
  w16(tiff, 10, ORIENTATION)
  w16(tiff, 12, TYPE_LONG)
  w32(tiff, 14, 2)
  w32(tiff, 18, 26)
  w32(tiff, 26, 6)
  return tiff
}

function buildCycleTiff(
  fanOut: number,
  orientation?: number,
  littleEndian = true
): Buffer {
  const w16 = (b: Buffer, o: number, v: number) =>
    littleEndian ? b.writeUInt16LE(v, o) : b.writeUInt16BE(v, o)
  const w32 = (b: Buffer, o: number, v: number) =>
    littleEndian ? b.writeUInt32LE(v, o) : b.writeUInt32BE(v, o)

  const ifd0Entries = (orientation ? 1 : 0) + 1
  const ifd0 = Buffer.alloc(2 + ifd0Entries * 12 + 4)
  w16(ifd0, 0, ifd0Entries)
  let slot = 2
  if (orientation) {
    entry(ifd0, slot, ORIENTATION, TYPE_SHORT, orientation, littleEndian)
    slot += 12
  }
  const exifPointerSlot = slot
  entry(ifd0, exifPointerSlot, EXIF_IFD_POINTER, TYPE_LONG, 0, littleEndian)

  const IFD0_OFF = 8
  const EXIF_OFF = IFD0_OFF + ifd0.length
  const exifIfd = Buffer.alloc(2 + fanOut * 12 + 4)
  w16(exifIfd, 0, fanOut)
  const GPS_OFF = EXIF_OFF + exifIfd.length
  const gpsIfd = Buffer.alloc(2 + fanOut * 12 + 4)
  w16(gpsIfd, 0, fanOut)
  for (let i = 0; i < fanOut; i++) {
    entry(
      exifIfd,
      2 + i * 12,
      GPS_IFD_POINTER,
      TYPE_LONG,
      GPS_OFF,
      littleEndian
    )
    entry(
      gpsIfd,
      2 + i * 12,
      EXIF_IFD_POINTER,
      TYPE_LONG,
      EXIF_OFF,
      littleEndian
    )
  }
  w32(ifd0, exifPointerSlot + 8, EXIF_OFF)

  const header = Buffer.alloc(8)
  header.write(littleEndian ? 'II' : 'MM', 0, 'ascii')
  w16(header, 2, 0x2a)
  w32(header, 4, IFD0_OFF)
  return Buffer.concat([header, ifd0, exifIfd, gpsIfd])
}

function app1(tiff: Buffer): Buffer {
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff])
  const seg = Buffer.alloc(4 + payload.length)
  seg.writeUInt16BE(0xffe1, 0)
  seg.writeUInt16BE(payload.length + 2, 2)
  payload.copy(seg, 4)
  return seg
}

function readIfd0(tiff: Buffer) {
  const le = tiff.toString('latin1', 0, 2) === 'II'
  const u16 = (o: number) => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o))
  const u32 = (o: number) => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o))
  const ifd0 = u32(4)
  const count = u16(ifd0)
  const tags = new Map<number, number>()
  for (let i = 0; i < count; i++) {
    const e = ifd0 + 2 + i * 12
    tags.set(u16(e), u16(e + 8))
  }
  return tags
}

function extractApp1Tiff(jpeg: Buffer): Buffer {
  let i = 2
  while (i + 4 <= jpeg.length) {
    if (jpeg[i] !== 0xff) break
    const marker = jpeg[i + 1]
    if (marker === 0xda) break
    const len = jpeg.readUInt16BE(i + 2)
    if (
      marker === 0xe1 &&
      jpeg.toString('latin1', i + 4, i + 10) === 'Exif\0\0'
    ) {
      return jpeg.subarray(i + 10, i + 2 + len)
    }
    i += 2 + len
  }
  throw new Error('no APP1 EXIF found')
}

// A JPEG marker segment (FF <marker> <length> <payload>).
function jpegSegment(marker: number, payload: Buffer): Buffer {
  const seg = Buffer.alloc(4 + payload.length)
  seg[0] = 0xff
  seg[1] = marker
  seg.writeUInt16BE(payload.length + 2, 2)
  payload.copy(seg, 4)
  return seg
}

// A bare TIFF header whose IFD0 offset is `ifd0Offset`, with no IFD of its own.
function tiffHeader(ifd0Offset: number): Buffer {
  const header = Buffer.alloc(8)
  header.write('II', 0, 'latin1')
  header.writeUInt16LE(0x2a, 2)
  header.writeUInt32LE(ifd0Offset, 4)
  return header
}

// A standalone IFD holding `count` EXIF-IFD pointer entries.
function pointerIfd(count: number): Buffer {
  const ifd = Buffer.alloc(2 + count * 12 + 4)
  ifd.writeUInt16LE(count, 0)
  for (let i = 0; i < count; i++) {
    entry(ifd, 2 + i * 12, EXIF_IFD_POINTER, TYPE_LONG, 0)
  }
  return ifd
}

const MINIMAL_JPEG_PREFIX = Buffer.from([0xff, 0xd8])
const MINIMAL_JPEG_SUFFIX = Buffer.from([0xff, 0xd9])
function jpegWith(tiff: Buffer): Buffer {
  return Buffer.concat([MINIMAL_JPEG_PREFIX, app1(tiff), MINIMAL_JPEG_SUFFIX])
}

function pngWith(tiff: Buffer): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = pngChunk('IHDR', Buffer.alloc(13))
  const exif = pngChunk('eXIf', tiff)
  const iend = pngChunk('IEND', Buffer.alloc(0))
  return Buffer.concat([sig, ihdr, exif, iend])
}
function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const t = Buffer.from(type, 'latin1')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])) >>> 0, 0)
  return Buffer.concat([len, t, data, crc])
}

function webpWith(tiff: Buffer): Buffer {
  // Minimal RIFF/WEBP with a VP8X chunk and an EXIF chunk. Not a decodable
  // image, but structurally valid for the chunk walker.
  const vp8x = riffChunk('VP8X', Buffer.alloc(10))
  const exif = riffChunk('EXIF', tiff)
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), vp8x, exif])
  const out = Buffer.concat([
    Buffer.from('RIFF', 'latin1'),
    Buffer.alloc(4),
    body,
  ])
  out.writeUInt32LE(body.length, 4)
  return out
}
function riffChunk(fourCC: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.write(fourCC, 0, 'latin1')
  head.writeUInt32LE(data.length, 4)
  const pad = data.length & 1 ? Buffer.from([0]) : Buffer.alloc(0)
  return Buffer.concat([head, data, pad])
}

// An ISOBMFF box: size(4) type(4) payload, or a size of 1 followed by a 64-bit
// size after the type.
function isoBox(type: string, payload: Buffer, size64 = false): Buffer {
  const head = Buffer.alloc(size64 ? 16 : 8)
  head.write(type, 4, 'latin1')
  if (size64) {
    head.writeUInt32BE(1, 0)
    head.writeBigUInt64BE(BigInt(head.length + payload.length), 8)
  } else {
    head.writeUInt32BE(head.length + payload.length, 0)
  }
  return Buffer.concat([head, payload])
}

// A size of 0 makes a box run to the end of its parent.
function toEnd(box: Buffer): Buffer {
  const copy = Buffer.from(box)
  copy.writeUInt32BE(0, 0)
  return copy
}

// The item info entry declaring the type of item `id`.
function infe(
  id: number,
  itemType: string,
  version = 2,
  size64 = false
): Buffer {
  const idSize = version === 3 ? 4 : 2
  const payload = Buffer.alloc(4 + idSize + 2 + 4 + 1)
  payload[0] = version
  payload.writeUIntBE(id, 4, idSize)
  payload.write(itemType, 4 + idSize + 2, 'latin1')
  return isoBox('infe', payload, size64)
}

// The item info box: an entry count, 16-bit in version 0 and 32-bit after,
// followed by the entries.
function iinf(entries: Buffer[], version = 0, size64 = false): Buffer {
  const head = Buffer.alloc(version === 0 ? 6 : 8)
  head[0] = version
  if (version === 0) {
    head.writeUInt16BE(entries.length, 4)
  } else {
    head.writeUInt32BE(entries.length, 4)
  }
  return isoBox('iinf', Buffer.concat([head, ...entries]), size64)
}

const AVIF_FTYP = isoBox('ftyp', Buffer.from('avif\0\0\0\0avifmif1', 'latin1'))
function avifWith(...metaChildren: Buffer[]): Buffer {
  // Minimal ftyp/meta/mdat layout. Not a decodable image, but structurally
  // valid for the box walker.
  const meta = isoBox('meta', Buffer.concat([Buffer.alloc(4), ...metaChildren]))
  return Buffer.concat([AVIF_FTYP, meta, isoBox('mdat', Buffer.alloc(8))])
}

// The buffer `sanitizeExif` should produce: `avif` with the one item type that
// reads `itemType` zeroed.
function withoutItemType(avif: Buffer, itemType: string): Buffer {
  const typeAt = avif.indexOf(itemType)
  assert.notStrictEqual(typeAt, -1, 'fixture should declare the item type')
  assert.strictEqual(avif.indexOf(itemType, typeAt + 1), -1)
  const expected = Buffer.from(avif)
  expected.fill(0, typeAt, typeAt + 4)
  return expected
}

// A real 16x32 AVIF whose EXIF item holds `tiff`.
async function realAvifWith(sharp: any, tiff: Buffer): Promise<Buffer> {
  const avif: Buffer = await sharp({
    create: {
      width: 16,
      height: 32,
      channels: 3,
      background: { r: 9, g: 9, b: 9 },
    },
  })
    .withExif({ IFD0: { ImageDescription: 'A'.repeat(tiff.length) } })
    .avif({ effort: 0 })
    .toBuffer()
  const exifAt = avif.indexOf(Buffer.from('Exif\0\0II*\0', 'latin1'))
  assert.notStrictEqual(exifAt, -1, 'sharp should write an EXIF item')
  tiff.copy(avif, exifAt + 6)
  return avif
}

async function expectOrientationOptimization(
  tiff: Buffer,
  expectedOrientation: number | undefined
) {
  const nextRequire = createRequire(require.resolve('next/package.json'))
  const sharp = nextRequire('sharp')
  const carrier: Buffer = await sharp({
    create: {
      width: 16,
      height: 32,
      channels: 3,
      background: { r: 9, g: 9, b: 9 },
    },
  })
    .jpeg()
    .toBuffer()
  const source = Buffer.concat([
    carrier.subarray(0, 2),
    app1(tiff),
    carrier.subarray(2),
  ])
  const original = Buffer.from(source)
  const dimensions =
    expectedOrientation === undefined
      ? { width: 16, height: 32 }
      : { width: 32, height: 16 }

  // Sanitizing must preserve how libvips handles the original encoding, whether
  // that means rotating it or leaving it as encoded.
  const originalRotated = await sharp(source)
    .rotate()
    .toBuffer({ resolveWithObject: true })
  expect(originalRotated.info).toMatchObject(dimensions)

  const sanitized = Buffer.from(source)
  await sanitizeExif(sanitized)
  const tags = readIfd0(extractApp1Tiff(sanitized))
  expect(tags.get(ORIENTATION)).toBe(expectedOrientation)

  const result = await imageOptimizer(
    {
      buffer: source,
      contentType: 'image/jpeg',
      cacheControl: undefined,
      etag: 'original-etag',
    },
    {
      href: '/exif.jpg',
      width: 64,
      quality: 75,
      mimeType: 'image/webp',
    },
    nextConfig,
    {}
  )
  expect(result.error).toBeUndefined()
  expect(await sharp(result.buffer).metadata()).toMatchObject({
    ...dimensions,
    format: 'webp',
  })
  expect(source).toEqual(original)
}

describe('sanitizeExif', () => {
  it('repairs PNG checksums without native zlib.crc32', async () => {
    const png = pngWith(buildCycleTiff(100, 6))
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('zlib', () => ({
          ...jest.requireActual('zlib'),
          crc32: undefined,
        }))
        const {
          sanitizeExif: sanitizeWithoutNativeCrc32,
        } = require('next/dist/server/image-optimizer/sanitize-exif')
        await sanitizeWithoutNativeCrc32(png)
      })
    } finally {
      jest.dontMock('zlib')
    }
    const dataStart = 8 + 25 + 8
    const dataEnd = dataStart + png.readUInt32BE(dataStart - 8)
    expect(png.readUInt32BE(dataEnd)).toBe(
      crc32(png.subarray(dataStart - 4, dataEnd))
    )
  })

  it.each([true, false])(
    'sanitizes before transforming without changing upstream bytes (little endian=%s)',
    async (littleEndian) => {
      const nextRequire = createRequire(require.resolve('next/package.json'))
      const sharp = nextRequire('sharp')
      const carrier: Buffer = await sharp({
        create: {
          width: 16,
          height: 32,
          channels: 3,
          background: { r: 9, g: 9, b: 9 },
        },
      })
        .jpeg()
        .toBuffer()
      const source = Buffer.concat([
        carrier.subarray(0, 2),
        app1(buildCycleTiff(100, 6, littleEndian)),
        carrier.subarray(2),
      ])
      const original = Buffer.from(source)
      const upstream = {
        buffer: source,
        contentType: 'image/jpeg',
        cacheControl: undefined,
        etag: 'original-etag',
      }
      const params = {
        href: '/exif.jpg',
        width: 64,
        quality: 75,
        mimeType: 'image/webp',
      }
      const result = await imageOptimizer(upstream, params, nextConfig, {})
      expect(result.error).toBeUndefined()
      expect(result.upstreamEtag).toBe(upstream.etag)
      expect(await sharp(result.buffer).metadata()).toMatchObject({
        width: 32,
        height: 16,
        format: 'webp',
      })
      expect(source).toEqual(original)

      const fallback = await imageOptimizer(
        upstream,
        params,
        {
          ...nextConfig,
          experimental: { ...nextConfig.experimental, imgOptMaxInputPixels: 1 },
        },
        {}
      )
      expect(fallback.error).toBeDefined()
      expect(fallback.buffer).toBe(source)
      expect(fallback.buffer).toEqual(original)
    }
  )

  it.each([
    ['BYTE', true, TYPE_BYTE],
    ['BYTE', false, TYPE_BYTE],
    ['LONG', true, TYPE_LONG],
    ['LONG', false, TYPE_LONG],
    ['SBYTE', true, TYPE_SBYTE],
    ['SBYTE', false, TYPE_SBYTE],
    ['SSHORT', true, TYPE_SSHORT],
    ['SSHORT', false, TYPE_SSHORT],
    ['SLONG', true, TYPE_SLONG],
    ['SLONG', false, TYPE_SLONG],
  ])(
    'preserves a %s Orientation through optimization (little endian=%s)',
    async (_label, littleEndian, type) => {
      await expectOrientationOptimization(
        buildOrientationTiff(type, littleEndian),
        6
      )
    }
  )

  it.each([true, false])(
    'preserves Orientation without a next-IFD offset (little endian=%s)',
    async (littleEndian) => {
      await expectOrientationOptimization(
        buildOrientationTiff(TYPE_SHORT, littleEndian, false),
        6
      )
    }
  )

  it.each([true, false])(
    'does not invent Orientation from a truncated value array (little endian=%s)',
    async (littleEndian) => {
      await expectOrientationOptimization(
        buildTruncatedOrientationTiff(littleEndian),
        undefined
      )
    }
  )

  it('strips EXIF/GPS sub-IFD pointers from a JPEG while keeping orientation', async () => {
    const jpeg = jpegWith(buildCycleTiff(100, 6))
    const original = Buffer.from(jpeg)
    await sanitizeExif(jpeg)

    assert.strictEqual(jpeg.length, original.length, 'length must be preserved')
    const tags = readIfd0(extractApp1Tiff(jpeg))
    assert.ok(!tags.has(EXIF_IFD_POINTER), 'EXIF IFD pointer must be gone')
    assert.ok(!tags.has(GPS_IFD_POINTER), 'GPS IFD pointer must be gone')
    assert.strictEqual(tags.get(ORIENTATION), 6, 'orientation must survive')
  })

  it('neutralizes pointers in an IFD0 anchored at offset 0 (regression)', async () => {
    // The header points IFD0 at offset 0, overlapping the TIFF header. libexif
    // parses it anyway and reads its entries at 2, 14, 26, ..., so a cycle
    // planted there must not survive — a zero offset must not be read as "no
    // IFD" — and the Orientation entry in the same IFD must be carried over.
    const tiff = Buffer.alloc(64)
    tiff.write('II', 0, 'ascii')
    tiff.writeUInt16LE(0x2a, 2)
    tiff.writeUInt32LE(0, 4) // IFD0 offset = 0
    entry(tiff, 14, EXIF_IFD_POINTER, TYPE_LONG, 0)
    entry(tiff, 26, GPS_IFD_POINTER, TYPE_LONG, 0)
    entry(tiff, 38, ORIENTATION, TYPE_SHORT, 7)

    const jpeg = jpegWith(tiff)
    await sanitizeExif(jpeg)
    const tags = readIfd0(extractApp1Tiff(jpeg))
    assert.ok(!tags.has(EXIF_IFD_POINTER), 'EXIF IFD pointer must be gone')
    assert.ok(!tags.has(GPS_IFD_POINTER), 'GPS IFD pointer must be gone')
    assert.strictEqual(tags.get(ORIENTATION), 7, 'orientation kept')
  })

  it('obliterates a cycle hidden behind an IFD0 count/entry overlap (regression)', async () => {
    // Overlapping entries can redirect an in-place pointer edit to a hidden cycle.
    const HIDDEN = 500
    const EXIF_OFF = 1000
    const GPS_OFF = 2000
    const IFD1 = 4998
    const IFD0 = 5000
    const tiff = Buffer.alloc(6206)
    tiff.write('II', 0, 'ascii')
    tiff.writeUInt16LE(0x2a, 2)
    tiff.writeUInt32LE(IFD0, 4)
    const cycle = (at: number, tag: number, target: number) => {
      tiff.writeUInt16LE(100, at)
      for (let i = 0; i < 100; i++) {
        entry(tiff, at + 2 + i * 12, tag, TYPE_LONG, target)
      }
    }
    cycle(EXIF_OFF, GPS_IFD_POINTER, GPS_OFF)
    cycle(GPS_OFF, EXIF_IFD_POINTER, EXIF_OFF)
    tiff.writeUInt16LE(1, HIDDEN)
    entry(tiff, HIDDEN + 2, EXIF_IFD_POINTER, TYPE_LONG, EXIF_OFF)
    tiff.writeUInt16LE(1, IFD1)
    entry(tiff, IFD1 + 2, EXIF_IFD_POINTER, 0, 0)
    tiff.writeUInt32LE(IFD1, 6202)
    tiff.writeUInt32LE(HIDDEN, IFD0 + 14)

    const jpeg = jpegWith(tiff)
    await sanitizeExif(jpeg)
    const cleaned = extractApp1Tiff(jpeg)
    assert.ok(
      !readIfd0(cleaned).has(EXIF_IFD_POINTER),
      'rebuilt IFD0 has no pointer'
    )
    assert.ok(
      !cleaned.includes(Buffer.from([0x69, 0x87])),
      'no EXIF-pointer tag bytes survive anywhere in the block'
    )
    assert.ok(
      !cleaned.includes(Buffer.from([0x25, 0x88])),
      'no GPS-pointer tag bytes survive anywhere in the block'
    )
  })

  it('strips pointers from a PNG eXIf chunk and fixes its CRC', async () => {
    const png = pngWith(buildCycleTiff(100, 3))
    await sanitizeExif(png)

    // locate the eXIf chunk and verify the CRC is valid after mutation
    let i = 8
    let checked = false
    while (i + 12 <= png.length) {
      const len = png.readUInt32BE(i)
      const type = png.toString('latin1', i + 4, i + 8)
      if (type === 'eXIf') {
        const tags = readIfd0(png.subarray(i + 8, i + 8 + len))
        assert.ok(!tags.has(EXIF_IFD_POINTER))
        assert.strictEqual(tags.get(ORIENTATION), 3)
        const expected = crc32(png.subarray(i + 4, i + 8 + len)) >>> 0
        assert.strictEqual(png.readUInt32BE(i + 8 + len), expected, 'CRC fixed')
        checked = true
      }
      if (type === 'IEND') break
      i += 12 + len
    }
    assert.ok(checked, 'eXIf chunk should have been found')
  })

  it('strips pointers from a WebP EXIF chunk without changing RIFF size', async () => {
    const webp = webpWith(buildCycleTiff(100, 8))
    const riffSizeBefore = webp.readUInt32LE(4)
    await sanitizeExif(webp)
    assert.strictEqual(webp.readUInt32LE(4), riffSizeBefore)

    let i = 12
    let checked = false
    while (i + 8 <= webp.length) {
      const size = webp.readUInt32LE(i + 4)
      if (webp.toString('latin1', i, i + 4) === 'EXIF') {
        const tags = readIfd0(webp.subarray(i + 8, i + 8 + size))
        assert.ok(!tags.has(EXIF_IFD_POINTER))
        assert.ok(!tags.has(GPS_IFD_POINTER))
        assert.strictEqual(tags.get(ORIENTATION), 8)
        checked = true
      }
      i += 8 + size + (size & 1)
    }
    assert.ok(checked, 'EXIF chunk should have been found')
  })

  it('neutralizes a real big-endian (MM) fixture and keeps it decodable', async () => {
    // A genuine MM-ordered TIFF carrying the cycle, injected into a real JPEG so
    // the byte-order branch is exercised end to end.
    const nextRequire = createRequire(require.resolve('next/package.json'))
    const sharp = nextRequire('sharp')
    const carrier: Buffer = await sharp({
      create: {
        width: 16,
        height: 32,
        channels: 3,
        background: { r: 9, g: 9, b: 9 },
      },
    })
      .jpeg()
      .toBuffer()
    const mm = buildCycleTiff(100, 6, false)
    assert.strictEqual(
      mm.toString('latin1', 0, 2),
      'MM',
      'fixture must be big-endian'
    )
    const malicious = Buffer.concat([
      carrier.subarray(0, 2),
      app1(mm),
      carrier.subarray(2),
    ])

    await sanitizeExif(malicious)

    const tags = readIfd0(extractApp1Tiff(malicious))
    assert.ok(!tags.has(EXIF_IFD_POINTER), 'EXIF IFD pointer must be gone')
    assert.ok(!tags.has(GPS_IFD_POINTER), 'GPS IFD pointer must be gone')
    assert.strictEqual(tags.get(ORIENTATION), 6, 'orientation must survive')

    // Decode the sanitized image: it must succeed and auto-orient to 32x16. A
    // surviving MM cycle would stall the decode; corrupted MM edits would make
    // it fail to decode or lose the orientation.
    const rotated = await sharp(malicious).rotate().toBuffer()
    const meta = await sharp(rotated).metadata()
    assert.strictEqual(`${meta.width}x${meta.height}`, '32x16')
  })

  it('leaves BigTIFF-flagged EXIF untouched (libexif parses only magic 0x2a)', async () => {
    // The four TIFF magics are II/MM × 0x2a (classic) / 0x2b (BigTIFF). libexif
    // rejects anything but 0x2a, so a BigTIFF EXIF blob never reaches the
    // recursion and is not a vector; the sanitizer must leave it exactly as-is
    // rather than rewrite bytes of a structure it (like libexif) does not parse.
    const variants: [string, (tiff: Buffer) => void][] = [
      ['II 0x2b', (t) => t.writeUInt16LE(0x2b, 2)],
      [
        'MM 0x2b',
        (t) => {
          t.write('MM', 0, 'latin1')
          t.writeUInt16BE(0x2b, 2)
        },
      ],
    ]
    for (const [label, flagBigTiff] of variants) {
      const tiff = buildCycleTiff(100, 6)
      flagBigTiff(tiff)
      const jpeg = jpegWith(tiff)
      const original = Buffer.from(jpeg)
      await sanitizeExif(jpeg)
      assert.ok(
        jpeg.equals(original),
        `BigTIFF ${label} must be left untouched`
      )
    }
  })

  it('does not touch a JPEG ICC profile (APP2) while neutralizing the cycle', async () => {
    // ICC profiles ride in APP2 (ICC_PROFILE), not APP1/EXIF, so the sanitizer
    // must leave them alone even as it neutralizes an APP1 cycle.
    const icc = jpegSegment(
      0xe2,
      Buffer.concat([
        Buffer.from('ICC_PROFILE\0\x01\x01', 'latin1'),
        Buffer.from('icc-app2-profile-sentinel'),
      ])
    )
    const app1Seg = app1(buildCycleTiff(100, 6))
    const iccStart = MINIMAL_JPEG_PREFIX.length + app1Seg.length
    const jpeg = Buffer.concat([
      MINIMAL_JPEG_PREFIX,
      app1Seg,
      icc,
      MINIMAL_JPEG_SUFFIX,
    ])

    await sanitizeExif(jpeg)

    assert.ok(
      jpeg.subarray(iccStart, iccStart + icc.length).equals(icc),
      'APP2 ICC segment must be untouched'
    )
    const tags = readIfd0(extractApp1Tiff(jpeg))
    assert.ok(
      !tags.has(EXIF_IFD_POINTER),
      'APP1 cycle must still be neutralized'
    )
    assert.strictEqual(tags.get(ORIENTATION), 6)
  })

  it('drops an in-EXIF ICC profile (tag 0x8773) but neutralizes the cycle', async () => {
    // ICC can also live inside the TIFF/EXIF as tag 0x8773. The block is rebuilt
    // down to Orientation, so an in-EXIF ICC is dropped along with the cycle.
    // That is fine: the optimizer strips all metadata from its output anyway,
    // and ICC in JPEG normally rides in APP2 (see the APP2 test), untouched here.
    const ICC_TAG = 0x8773
    const TYPE_UNDEFINED = 7
    const icc = Buffer.from('icc-as-exif-tag-sentinel-profile')
    const fanOut = 100

    const ifd0 = Buffer.alloc(2 + 3 * 12 + 4)
    ifd0.writeUInt16LE(3, 0)
    entry(ifd0, 2, ORIENTATION, TYPE_SHORT, 6)
    const IFD0_OFF = 8
    const EXIF_OFF = IFD0_OFF + ifd0.length
    const exifIfd = Buffer.alloc(2 + fanOut * 12 + 4)
    exifIfd.writeUInt16LE(fanOut, 0)
    const GPS_OFF = EXIF_OFF + exifIfd.length
    const gpsIfd = Buffer.alloc(2 + fanOut * 12 + 4)
    gpsIfd.writeUInt16LE(fanOut, 0)
    const ICC_OFF = GPS_OFF + gpsIfd.length
    for (let i = 0; i < fanOut; i++) {
      entry(exifIfd, 2 + i * 12, GPS_IFD_POINTER, TYPE_LONG, GPS_OFF)
      entry(gpsIfd, 2 + i * 12, EXIF_IFD_POINTER, TYPE_LONG, EXIF_OFF)
    }
    // ICC tag (type UNDEFINED, count = blob length, value = offset to the blob).
    ifd0.writeUInt16LE(ICC_TAG, 2 + 12)
    ifd0.writeUInt16LE(TYPE_UNDEFINED, 2 + 12 + 2)
    ifd0.writeUInt32LE(icc.length, 2 + 12 + 4)
    ifd0.writeUInt32LE(ICC_OFF, 2 + 12 + 8)
    entry(ifd0, 2 + 24, EXIF_IFD_POINTER, TYPE_LONG, EXIF_OFF)

    const header = Buffer.alloc(8)
    header.write('II', 0, 'ascii')
    header.writeUInt16LE(0x2a, 2)
    header.writeUInt32LE(IFD0_OFF, 4)
    const tiff = Buffer.concat([header, ifd0, exifIfd, gpsIfd, icc])

    const jpeg = jpegWith(tiff)
    await sanitizeExif(jpeg)

    const cleaned = extractApp1Tiff(jpeg)
    const tags = readIfd0(cleaned)
    assert.ok(!tags.has(EXIF_IFD_POINTER), 'EXIF IFD pointer must be gone')
    assert.ok(!tags.has(ICC_TAG), 'in-EXIF ICC is dropped with the rest')
    assert.strictEqual(tags.get(ORIENTATION), 6, 'orientation must survive')
    assert.ok(!cleaned.includes(icc), 'ICC blob is gone')
  })

  it('is a no-op on non-image and malformed input, never throwing', async () => {
    for (const buf of [
      Buffer.alloc(0),
      Buffer.from([0xff]),
      Buffer.from('not an image at all'),
      Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00]), // JPEG, truncated APP1
      Buffer.concat([MINIMAL_JPEG_PREFIX, MINIMAL_JPEG_SUFFIX]), // JPEG, no EXIF
    ]) {
      const copy = Buffer.from(buf)
      await assert.doesNotReject(sanitizeExif(buf))
      assert.deepStrictEqual(buf, copy, 'unchanged when there is nothing to do')
    }
  })

  it('is idempotent', async () => {
    const once = jpegWith(buildCycleTiff(100, 6))
    await sanitizeExif(once)
    const twice = Buffer.from(once)
    await sanitizeExif(twice)
    assert.deepStrictEqual(twice, once)
  })

  it('never follows a JPEG IFD offset out of its own APP1 segment', async () => {
    // IFD0 offset points past the 8-byte TIFF block, at a directory of pointer
    // tags in the next segment. libexif never sees those bytes as part of this
    // EXIF, so the sanitizer must not read them: it may rebuild this APP1's own
    // 8-byte block, but the following segment must stay byte-identical.
    const tiffStart = 2 + 4 + 6
    const directoryStart = 2 + 4 + 6 + 8 + 4
    const jpeg = Buffer.concat([
      MINIMAL_JPEG_PREFIX,
      app1(tiffHeader(directoryStart - tiffStart)),
      jpegSegment(0xe2, pointerIfd(1)),
      MINIMAL_JPEG_SUFFIX,
    ])
    const original = Buffer.from(jpeg)
    await sanitizeExif(jpeg)
    assert.ok(
      jpeg.subarray(0, tiffStart).equals(original.subarray(0, tiffStart))
    )
    assert.ok(
      jpeg.subarray(tiffStart + 8).equals(original.subarray(tiffStart + 8)),
      'the next segment must be untouched'
    )
  })

  it('never follows a PNG IFD offset out of its own eXIf chunk', async () => {
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    const ihdr = pngChunk('IHDR', Buffer.alloc(13))
    const tiffStart = sig.length + ihdr.length + 8
    const directoryStart = tiffStart + 8 + 4 + 8
    const png = Buffer.concat([
      sig,
      ihdr,
      pngChunk('eXIf', tiffHeader(directoryStart - tiffStart)),
      pngChunk('tEXt', pointerIfd(1)),
      pngChunk('IEND', Buffer.alloc(0)),
    ])
    const original = Buffer.from(png)
    await sanitizeExif(png)
    // The eXIf data (and its recomputed CRC) may change; the next chunk, holding
    // the out-of-chunk directory, must not.
    assert.ok(
      png.subarray(0, tiffStart).equals(original.subarray(0, tiffStart))
    )
    assert.ok(
      png
        .subarray(tiffStart + 8 + 4)
        .equals(original.subarray(tiffStart + 8 + 4)),
      'the next chunk must be untouched'
    )
  })

  it('stays linear when many EXIF segments point at one shared directory', async () => {
    // Each segment may only be scanned within its own bytes, so the total work
    // is bounded by the input size no matter how many segments reference the
    // same directory elsewhere in the file.
    const segments = 50_000
    const segmentLength = 4 + 6 + 8
    const directoryStart = 2 + segments * segmentLength + 2
    const parts: Buffer[] = [MINIMAL_JPEG_PREFIX]
    for (let k = 0; k < segments; k++) {
      const tiffStart = 2 + k * segmentLength + 4 + 6
      parts.push(app1(tiffHeader(directoryStart - tiffStart)))
    }
    parts.push(MINIMAL_JPEG_SUFFIX, pointerIfd(4096))
    const jpeg = Buffer.concat(parts)
    const original = Buffer.from(jpeg)

    const startedAt = performance.now()
    await sanitizeExif(jpeg)
    const elapsedMs = performance.now() - startedAt

    assert.ok(
      elapsedMs < 500,
      `sanitizing ${jpeg.length} bytes took ${Math.round(elapsedMs)}ms`
    )
    // The APP1 blocks are rebuilt, but the shared directory they point at (after
    // EOI, where the walk stops) must be untouched.
    assert.ok(
      jpeg.subarray(directoryStart).equals(original.subarray(directoryStart)),
      'shared directory must be untouched'
    )
  })

  it('yields to the event loop during a JPEG marker prefix', async () => {
    const fill = Buffer.alloc(512 * 1024, 0xff)
    const tiff = buildOrientationTiff(TYPE_SHORT, false)
    const jpeg = Buffer.concat([
      MINIMAL_JPEG_PREFIX,
      fill,
      app1(tiff),
      MINIMAL_JPEG_SUFFIX,
    ])
    const tiffStart = MINIMAL_JPEG_PREFIX.length + fill.length + 4 + 6
    const exif = jpeg.subarray(tiffStart, tiffStart + tiff.length)
    const byteOrderOnNextTurn = new Promise<string>((resolve) => {
      setImmediate(() => resolve(exif.toString('ascii', 0, 2)))
    })

    await sanitizeExif(jpeg)

    expect(await byteOrderOnNextTurn).toBe('MM')
    expect(exif.toString('ascii', 0, 2)).toBe('II')
    expect(readIfd0(exif).get(ORIENTATION)).toBe(6)
  })

  it('finds APP1 wherever libjpeg does between SOI and SOS', async () => {
    const cases: [string, Buffer][] = [
      ['fill bytes', Buffer.from([0xff, 0xff])],
      ['a parameterless marker', Buffer.from([0xff, 0xd0])],
      ['an empty segment', Buffer.from([0xff, 0xe2, 0x00, 0x00])],
      ['stray bytes', Buffer.from([0x00, 0x42])],
    ]
    for (const [name, prefix] of cases) {
      const tiff = buildCycleTiff(10, 6)
      const jpeg = Buffer.concat([
        MINIMAL_JPEG_PREFIX,
        prefix,
        app1(tiff),
        MINIMAL_JPEG_SUFFIX,
      ])
      await sanitizeExif(jpeg)
      const tiffStart = 2 + prefix.length + 4 + 6
      const tags = readIfd0(jpeg.subarray(tiffStart, tiffStart + tiff.length))
      assert.ok(!tags.has(EXIF_IFD_POINTER), `${name}: pointer must be gone`)
      assert.strictEqual(tags.get(ORIENTATION), 6, `${name}: orientation`)
    }
  })

  it('walks into WebP animation frames, as libwebp does', async () => {
    const tiff = buildCycleTiff(10, 6)
    const vp8x = riffChunk('VP8X', Buffer.alloc(10))
    const anmf = riffChunk(
      'ANMF',
      Buffer.concat([Buffer.alloc(16), riffChunk('EXIF', tiff)])
    )
    const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), vp8x, anmf])
    const webp = Buffer.concat([
      Buffer.from('RIFF', 'latin1'),
      Buffer.alloc(4),
      body,
    ])
    webp.writeUInt32LE(body.length, 4)

    await sanitizeExif(webp)
    const tiffStart = 12 + vp8x.length + 8 + 16 + 8
    const tags = readIfd0(webp.subarray(tiffStart, tiffStart + tiff.length))
    assert.ok(!tags.has(EXIF_IFD_POINTER))
    assert.strictEqual(tags.get(ORIENTATION), 6)
  })

  it('keeps the image decodable and still auto-orients after sanitizing', async () => {
    // Build a real 16x32 JPEG that carries orientation=6, inject the cycle, then
    // sanitize: sharp must still rotate it to 32x16 (auto-orient preserved).
    const nextRequire = createRequire(require.resolve('next/package.json'))
    const sharp = nextRequire('sharp')
    const carrier: Buffer = await sharp({
      create: {
        width: 16,
        height: 32,
        channels: 3,
        background: { r: 9, g: 9, b: 9 },
      },
    })
      .jpeg()
      .toBuffer()
    const malicious = Buffer.concat([
      carrier.subarray(0, 2),
      app1(buildCycleTiff(100, 6)),
      carrier.subarray(2),
    ])
    await sanitizeExif(malicious)
    const rotated = await sharp(malicious).rotate().toBuffer()
    const meta = await sharp(rotated).metadata()
    assert.strictEqual(`${meta.width}x${meta.height}`, '32x16')
  })

  it('retypes the EXIF item of an AVIF, whatever its case or infe layout', async () => {
    // libvips matches the item type case-insensitively, and the type sits at a
    // different offset in a version 3 entry or behind a 64-bit box size.
    for (const itemType of ['Exif', 'exif', 'EXIF', 'eXIf']) {
      for (const version of [2, 3]) {
        for (const size64 of [false, true]) {
          const avif = avifWith(
            iinf([infe(1, 'av01'), infe(2, itemType, version, size64)])
          )
          const expected = withoutItemType(avif, itemType)
          await sanitizeExif(avif)
          assert.ok(
            avif.equals(expected),
            `${itemType}, infe v${version}, 64-bit size ${size64}: only the item type may change`
          )
        }
      }
    }
  })

  it('finds the EXIF item wherever libheif does inside the meta box', async () => {
    const exifItem = infe(2, 'Exif')
    const other = isoBox('free', Buffer.from('padding'))
    const cases: [string, Buffer][] = [
      [
        'after other boxes in meta',
        avifWith(other, isoBox('hdlr', Buffer.alloc(24)), iinf([exifItem])),
      ],
      [
        'between other boxes in iinf',
        avifWith(iinf([other, infe(1, 'av01'), other, exifItem, other])),
      ],
      ['in a version 1 iinf', avifWith(iinf([infe(1, 'av01'), exifItem], 1))],
      [
        'in an iinf with a 64-bit size',
        avifWith(iinf([infe(1, 'av01'), exifItem], 0, true)),
      ],
      [
        'in an iinf that runs to the end of meta',
        avifWith(other, toEnd(iinf([infe(1, 'av01'), exifItem]))),
      ],
      [
        'in an entry that runs to the end of iinf',
        avifWith(iinf([infe(1, 'av01'), toEnd(exifItem)]), other),
      ],
      [
        'in the last of several meta boxes',
        Buffer.concat([
          AVIF_FTYP,
          isoBox('meta', Buffer.concat([Buffer.alloc(4), iinf([])])),
          isoBox('mdat', Buffer.alloc(8), true),
          isoBox('meta', Buffer.concat([Buffer.alloc(4), iinf([exifItem])])),
        ]),
      ],
      [
        'in a meta box that runs to the end of the file',
        Buffer.concat([
          AVIF_FTYP,
          Buffer.from([0, 0, 0, 4]),
          toEnd(
            isoBox('meta', Buffer.concat([Buffer.alloc(4), iinf([exifItem])]))
          ),
        ]),
      ],
    ]
    for (const [name, avif] of cases) {
      const expected = withoutItemType(avif, 'Exif')
      await sanitizeExif(avif)
      assert.ok(avif.equals(expected), `${name}: only the item type may change`)
    }
  })

  it('leaves an AVIF without an EXIF item untouched', async () => {
    // Only an entry of the item info box declares an item. The same bytes
    // elsewhere, such as in the image data, are not one.
    const lookalike = infe(3, 'Exif')
    const avif = Buffer.concat([
      avifWith(
        iinf([infe(1, 'av01'), infe(2, 'mime')]),
        lookalike,
        isoBox('free', lookalike)
      ),
      isoBox('mdat', lookalike),
    ])
    const original = Buffer.from(avif)
    await sanitizeExif(avif)
    assert.ok(avif.equals(original))
  })

  it('makes an AVIF that keeps its EXIF in a mini box undecodable', async () => {
    // libheif expands a top-level mini box into items itself, so there is no
    // infe entry to retype. Wherever its file reader finds one, sharp must not
    // be handed a HEIF.
    const mini = isoBox('mini', Buffer.from('minimized image'))
    const cases: [string, Buffer[]][] = [
      ['right after ftyp', [mini]],
      ['after other boxes', [isoBox('free', Buffer.alloc(3)), mini]],
      [
        'after a box shorter than its header',
        [Buffer.from([0, 0, 0, 4]), mini],
      ],
      [
        'after a box with a 64-bit size',
        [isoBox('free', Buffer.alloc(8), true), mini],
      ],
      ['with a 64-bit size', [isoBox('mini', Buffer.alloc(8), true)]],
      ['running to the end of the file', [toEnd(mini)]],
      ['beside a meta box', [isoBox('meta', Buffer.alloc(4)), mini]],
    ]
    for (const [name, boxes] of cases) {
      const avif = Buffer.concat([AVIF_FTYP, ...boxes])
      await sanitizeExif(avif)
      assert.notStrictEqual(
        avif.toString('latin1', 4, 8),
        'ftyp',
        `${name}: must not remain a HEIF`
      )
    }
  })

  it('keeps an AVIF whose "mini" bytes are not a top-level box', async () => {
    const avif = Buffer.concat([
      avifWith(isoBox('mini', Buffer.alloc(4))),
      isoBox('mdat', isoBox('mini', Buffer.alloc(4))),
    ])
    const original = Buffer.from(avif)
    await sanitizeExif(avif)
    assert.ok(avif.equals(original))
  })

  it('makes an AVIF undecodable rather than walk it without bound', async () => {
    // The EXIF item and the mini box sit behind more boxes than a real file
    // has, so the walk never reaches them: the file must not stay decodable.
    const cases: [string, Buffer][] = [
      [
        'item entries',
        avifWith(
          iinf([...Array(10_000).fill(infe(1, 'av01')), infe(2, 'Exif')])
        ),
      ],
      [
        'top-level boxes',
        Buffer.concat([
          AVIF_FTYP,
          Buffer.alloc(40_000, Buffer.from([0, 0, 0, 4])),
          isoBox('mini', Buffer.from('minimized image')),
        ]),
      ],
    ]
    for (const [name, avif] of cases) {
      await sanitizeExif(avif)
      assert.notStrictEqual(
        avif.toString('latin1', 4, 8),
        'ftyp',
        `${name}: must not remain a HEIF`
      )
    }
  })

  it('sanitizes an AVIF before transforming without changing upstream bytes', async () => {
    const nextRequire = createRequire(require.resolve('next/package.json'))
    const sharp = nextRequire('sharp')
    const source = await realAvifWith(sharp, buildCycleTiff(100, 6))
    const original = Buffer.from(source)
    const params = {
      href: '/exif.avif',
      width: 64,
      quality: 75,
      mimeType: 'image/webp',
    }
    const result = await imageOptimizer(
      {
        buffer: source,
        contentType: 'image/avif',
        cacheControl: undefined,
        etag: 'original-etag',
      },
      params,
      nextConfig,
      {}
    )
    expect(result.error).toBeUndefined()
    expect(source).toEqual(original)
    if (!avifDecodes) {
      // The AVIF passed through, so there is nothing left to check.
      expect(result.buffer).toBe(source)
      return
    }
    expect(await sharp(result.buffer).metadata()).toMatchObject({
      width: 16,
      height: 32,
      format: 'webp',
    })

    // An AVIF that cannot be sanitized falls back to the upstream bytes.
    const unsafe = Buffer.concat([source, isoBox('mini', Buffer.alloc(8))])
    const fallback = await imageOptimizer(
      {
        buffer: unsafe,
        contentType: 'image/avif',
        cacheControl: undefined,
        etag: 'original-etag',
      },
      params,
      nextConfig,
      {}
    )
    expect(fallback.error).toBeDefined()
    expect(fallback.buffer).toBe(unsafe)
    expect(fallback.buffer.subarray(0, source.length)).toEqual(original)
  })
  itWhenAvifDecodes(
    'drops only the EXIF of a real AVIF and keeps it decodable',
    async () => {
      const nextRequire = createRequire(require.resolve('next/package.json'))
      const sharp = nextRequire('sharp')
      const benign = await realAvifWith(sharp, tiffHeader(8))
      const pixels = await sharp(benign).raw().toBuffer()
      assert.ok(
        (await sharp(benign).metadata()).exif,
        'fixture must carry EXIF'
      )

      await sanitizeExif(benign)
      assert.strictEqual((await sharp(benign).metadata()).exif, undefined)
      assert.ok(pixels.equals(await sharp(benign).raw().toBuffer()))
    }
  )
})
