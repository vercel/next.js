import { readFile } from 'fs-extra'
import { join } from 'path'
import { imageOptimizerTransform } from 'next/experimental/image-optimizer-transform'
import { optimizeImage } from 'next/dist/server/image-optimizer/sharp'

jest.mock('next/dist/server/image-optimizer/sharp')

beforeEach(() => {
  jest.mocked(optimizeImage).mockReset()
})

async function transform(
  filename: string,
  mimeType: string,
  maxInputPixels?: number
) {
  const buffer = await readFile(join(__dirname, 'images', filename))
  jest.mocked(optimizeImage).mockResolvedValueOnce(buffer)
  return imageOptimizerTransform(
    { buffer, contentType: null, cacheControl: null, etag: 'foo' },
    { href: `/${filename}`, width: 64, quality: 75, mimeType },
    maxInputPixels === undefined ? {} : { maxInputPixels }
  )
}

it.each(['image/webp', 'image/avif', 'image/jpeg'])(
  'divides the configured pixel limit by 4 for an AVIF source with %s output',
  async (mimeType) => {
    await transform('test.avif', mimeType, 100_000_000)

    expect(optimizeImage).toHaveBeenCalledWith(
      expect.objectContaining({ maxInputPixels: 25_000_000 })
    )
  }
)

it('divides the default pixel limit by 4 for an AVIF source', async () => {
  await transform('test.avif', 'image/webp')

  expect(optimizeImage).toHaveBeenCalledWith(
    expect.objectContaining({ maxInputPixels: 16_777_216 })
  )
})

it('uses a default pixel limit of 8,192 x 8,192 for other sources', async () => {
  await transform('test.png', 'image/webp')

  expect(optimizeImage).toHaveBeenCalledWith(
    expect.objectContaining({ maxInputPixels: 67_108_864 })
  )
})

it.each([
  ['test.png', 'image/avif'],
  ['test.jpg', 'image/avif'],
  ['test.png', 'image/webp'],
])(
  'leaves the configured pixel limit unchanged for %s with %s output',
  async (filename, mimeType) => {
    await transform(filename, mimeType, 100_000_000)

    expect(optimizeImage).toHaveBeenCalledWith(
      expect.objectContaining({ maxInputPixels: 100_000_000 })
    )
  }
)
