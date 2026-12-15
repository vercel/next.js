/* eslint-env jest */
import {
  imageOptimizer,
  validatePngChunks,
} from 'next/dist/server/image-optimizer'
import { readFile } from 'fs-extra'
import { join } from 'path'

const nextConfig = {
  experimental: {
    imgOptConcurrency: null,
    imgOptMaxInputPixels: 268_402_689,
    imgOptSequentialRead: null,
    imgOptTimeoutInSeconds: 7,
  },
  images: { dangerouslyAllowSVG: false, minimumCacheTTL: 60 },
}

const getImage = (filename: string) =>
  readFile(join(__dirname, 'images', filename))

function optimizePng(buffer: Buffer) {
  return imageOptimizer(
    {
      buffer,
      contentType: undefined,
      cacheControl: null,
      etag: 'source-etag',
    },
    { href: '/test.png', width: 64, quality: 75, mimeType: 'image/webp' },
    nextConfig,
    {}
  )
}

// A zero-length tEXt chunk.
const emptyTextChunk = Buffer.from('00000000744558749642c585', 'hex')

describe('imageOptimizer', () => {
  it('optimizes a PNG with a truncated final chunk', async () => {
    const source = await getImage('test.png')
    // The width and quality of a blur placeholder request in development.
    const result = await imageOptimizer(
      {
        buffer: source.subarray(0, -1),
        contentType: undefined,
        cacheControl: undefined,
        etag: 'source-etag',
      },
      { href: '/image', width: 8, quality: 70, mimeType: 'image/webp' },
      nextConfig,
      { isDev: true, silent: true }
    )
    expect(result.contentType).toBe('image/svg+xml')
  })

  it('optimizes a PNG with many IDAT chunks and padding after IEND', async () => {
    const source = await getImage('test.png')
    // A zero-length IDAT chunk.
    const chunk = Buffer.from('000000004944415435af061e', 'hex')
    const result = await optimizePng(
      Buffer.concat([
        source.subarray(0, -12),
        Buffer.alloc(10_000 * chunk.length).fill(chunk),
        source.subarray(-12),
        Buffer.alloc(10_000 * 12),
      ])
    )
    expect(result.contentType).toBe('image/webp')
  })

  it('rejects a PNG with more than 1,000 chunks before IDAT', async () => {
    const source = await getImage('test.png')
    const idat = source.indexOf('IDAT') - 4
    await expect(
      optimizePng(
        Buffer.concat([
          source.subarray(0, idat),
          Buffer.alloc(1_000 * emptyTextChunk.length).fill(emptyTextChunk),
          source.subarray(idat),
        ])
      )
    ).rejects.toMatchObject({
      statusCode: 400,
      message: 'Invalid PNG: too many chunks',
    })
  })

  it('optimizes an APNG with a separate default image after checking its pre-IDAT chunks', async () => {
    const source = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAAAAADRSSBWAAAACGFjVEwAAAABAAAAALQt6aAAAAALSURBVHicY2BgAAAAAwABuK06YwAAABpmY1RMAAAAAAAAAAIAAAABAAAAAAAAAAAAAQAKAAD5KbZ5AAAAD2ZkQVQAAAABeJxj+P8fAAMAAf8NGsM+AAAAAElFTkSuQmCC',
      'base64'
    )
    const readChunk = jest.spyOn(source, 'readUInt32BE')
    validatePngChunks(source)
    expect(readChunk).toHaveBeenLastCalledWith(source.indexOf('IDAT'))
    readChunk.mockRestore()

    const result = await optimizePng(source)
    expect(result.contentType).toBe('image/webp')
  })

  it('rejects an APNG with more than 100,000 animation scan chunks', async () => {
    const source = await getImage('test.png')
    const idat = source.indexOf('IDAT') - 4
    // acTL and fcTL for a single 400x400 frame.
    const animation = Buffer.from(
      '000000086163544c0000000100000000b42de9a0' +
        '0000001a6663544c00000000000001900000019000000000000000000001000a00007cdf4d19',
      'hex'
    )
    await expect(
      optimizePng(
        Buffer.concat([
          source.subarray(0, idat),
          animation,
          source.subarray(idat, -12),
          Buffer.alloc(100_000 * emptyTextChunk.length).fill(emptyTextChunk),
          source.subarray(-12),
        ])
      )
    ).rejects.toMatchObject({
      statusCode: 400,
      message: 'Invalid PNG: too many chunks',
    })
  })

  it('rejects an APNG with more than 100,000 animation scan chunks after an fcTL whose type has a high bit set', async () => {
    const source = await getImage('test.png')
    const idat = source.indexOf('IDAT') - 4
    // acTL and fcTL for a single 400x400 frame.
    const animation = Buffer.from(
      '000000086163544c0000000100000000b42de9a0' +
        '0000001a6663544c00000000000001900000019000000000000000000001000a00007cdf4d19',
      'hex'
    )
    // The animation detector on this branch reads this type as fcTL too.
    animation[animation.indexOf('fcTL')] |= 0x80
    await expect(
      optimizePng(
        Buffer.concat([
          source.subarray(0, idat),
          animation,
          source.subarray(idat, -12),
          Buffer.alloc(100_000 * emptyTextChunk.length).fill(emptyTextChunk),
          source.subarray(-12),
        ])
      )
    ).rejects.toMatchObject({
      statusCode: 400,
      message: 'Invalid PNG: too many chunks',
    })
  })

  it('rejects a PNG with acTL and more than 100,000 chunks after fdAT', async () => {
    const source = await getImage('test.png')
    const idat = source.indexOf('IDAT') - 4
    // acTL and fcTL for a single 400x400 frame.
    const animation = Buffer.from(
      '000000086163544c0000000100000000b42de9a0' +
        '0000001a6663544c00000000000001900000019000000000000000000001000a00007cdf4d19',
      'hex'
    )
    // A second fcTL followed by a zero-length fdAT. The checksums are not
    // read before the chunk count.
    const secondFrame = Buffer.from(
      '0000001a6663544c00000001000001900000019000000000000000000001000a000000000000' +
        '000000006664415400000000',
      'hex'
    )
    await expect(
      optimizePng(
        Buffer.concat([
          source.subarray(0, idat),
          animation,
          source.subarray(idat, -12),
          secondFrame,
          Buffer.alloc(100_000 * emptyTextChunk.length).fill(emptyTextChunk),
          source.subarray(-12),
        ])
      )
    ).rejects.toMatchObject({
      statusCode: 400,
      message: 'Invalid PNG: too many chunks',
    })
  })
})
