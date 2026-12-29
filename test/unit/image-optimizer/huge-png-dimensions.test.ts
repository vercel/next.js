import {
  ImageError,
  imageOptimizerTransform,
} from 'next/experimental/image-optimizer-transform'
import { optimizeImage } from 'next/dist/server/image-optimizer/sharp'

jest.mock('next/dist/server/image-optimizer/sharp')

beforeEach(() => {
  jest.mocked(optimizeImage).mockClear()
})

function transform(buffer: Buffer) {
  return imageOptimizerTransform(
    { buffer, contentType: null, cacheControl: null, etag: 'foo' },
    { href: '/image', width: 64, quality: 75, mimeType: 'image/webp' }
  )
}

it.each([
  ['65,535 x 1 px', 'iVBORw0KGgoAAAANSUhEUgAA//8AAAABCAIAAACEyXxe'],
  ['1 x 65,535 px', 'iVBORw0KGgoAAAANSUhEUgAAAAEAAP//CAIAAAAt2WGH'],
])('passes the %s PNG to optimizeImage', async (_description, base64) => {
  const buffer = Buffer.from(base64, 'base64')
  jest.mocked(optimizeImage).mockResolvedValueOnce(buffer)

  const result = await transform(buffer)

  expect(optimizeImage).toHaveBeenCalledWith(
    expect.objectContaining({ buffer })
  )
  expect(result.optimized).toBe(true)
})

it.each([
  [
    '65,536 x 1 px',
    'iVBORw0KGgoAAAANSUhEUgABAAAAAAABCAIAAADkEHSP',
    'Invalid PNG width: 65536 pixels',
  ],
  [
    '1 x 65,536 px',
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAQAACAIAAACXgYDl',
    'Invalid PNG height: 65536 pixels',
  ],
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
  ['truncated', 'iVBORw0KGgo=', 'Invalid PNG header: missing IHDR chunk'],
])(
  'returns the original %s PNG before calling optimizeImage',
  async (_description, base64, message) => {
    const buffer = Buffer.from(base64, 'base64')

    const result = await transform(buffer)

    expect(optimizeImage).not.toHaveBeenCalled()
    expect(result.error).toBeInstanceOf(ImageError)
    expect(result.error).toMatchObject({ statusCode: 400, message })
    expect(result.optimized).toBe(false)
    expect(result.buffer).toBe(buffer)
    expect(result.contentType).toBe('image/png')
  }
)
