/* eslint-env jest */
import {
  getSharp,
  ImageError,
  imageOptimizer,
} from 'next/dist/server/image-optimizer'

const nextConfig = {
  experimental: {
    imgOptConcurrency: null,
    imgOptMaxInputPixels: 268_402_689,
    imgOptSequentialRead: null,
    imgOptTimeoutInSeconds: 7,
  },
  images: { dangerouslyAllowSVG: false, minimumCacheTTL: 60 },
}

function createPng(width: number, height: number) {
  return getSharp(null)({
    create: { width, height, channels: 3, background: 'black' },
  })
    .png()
    .toBuffer()
}

function optimize(buffer: Buffer) {
  return imageOptimizer(
    { buffer, contentType: null, cacheControl: null, etag: 'source-etag' },
    { href: '/image', width: 64, quality: 75, mimeType: 'image/png' },
    nextConfig,
    {}
  )
}

it.each([
  [65_535, 1],
  [1, 65_535],
])('optimizes a %i x %i px PNG', async (width, height) => {
  const buffer = await createPng(width, height)

  const result = await optimize(buffer)

  expect(result.error).toBeUndefined()
  expect(result.contentType).toBe('image/png')
  expect(result.etag).not.toBe('source-etag')
  expect(result.buffer.equals(buffer)).toBe(false)
})

it.each([
  [65_536, 1, 'Invalid PNG width: 65536 pixels'],
  [1, 65_536, 'Invalid PNG height: 65536 pixels'],
])(
  'returns the original %i x %i px PNG without optimizing it',
  async (width, height, message) => {
    const buffer = await createPng(width, height)

    const result = await optimize(buffer)

    expect(result.error).toBeInstanceOf(ImageError)
    expect(result.error).toMatchObject({ statusCode: 400, message })
    expect(result.buffer).toBe(buffer)
    expect(result.contentType).toBe('image/png')
    expect(result.etag).toBe('source-etag')
  }
)

// These buffers are a PNG signature and an IHDR chunk with no image data, so
// the stated size can only come from the header.
it.each([
  [
    '32,000,000 x 2 px',
    'iVBORw0KGgoAAAANSUhEUgHoSAAAAAACCAIAAAAGpR53',
    'Invalid PNG width: 32000000 pixels',
  ],
  [
    '2 x 32,000,000 px',
    'iVBORw0KGgoAAAANSUhEUgAAAAIB6EgACAIAAACAtirx',
    'Invalid PNG height: 32000000 pixels',
  ],
])(
  'returns the original %s PNG header without decoding it',
  async (_description, base64, message) => {
    const buffer = Buffer.from(base64, 'base64')

    const result = await optimize(buffer)

    expect(result.error).toBeInstanceOf(ImageError)
    expect(result.error).toMatchObject({ statusCode: 400, message })
    expect(result.buffer).toBe(buffer)
    expect(result.contentType).toBe('image/png')
  }
)

it('returns the original PNG when it ends before the IHDR chunk', async () => {
  const buffer = Buffer.from('iVBORw0KGgo=', 'base64')

  const result = await optimize(buffer)

  expect(result.error).toBeInstanceOf(ImageError)
  expect(result.error).toMatchObject({
    statusCode: 400,
    message: 'Invalid PNG header: missing IHDR chunk',
  })
  expect(result.buffer).toBe(buffer)
  expect(result.contentType).toBe('image/png')
})
