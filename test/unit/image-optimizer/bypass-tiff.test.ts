/* eslint-env jest */
import { imageOptimizer } from 'next/dist/server/image-optimizer'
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

describe('imageOptimizer', () => {
  it.each([
    ['a resize request', { width: 64, quality: 75 }, {}],
    // The width and quality of a blur placeholder request in development.
    ['a blur placeholder request', { width: 8, quality: 70 }, { isDev: true }],
  ])('bypasses tiff buffers for %s', async (_description, params, opts) => {
    const buffer = await readFile(join(__dirname, './images/test.tiff'))

    const result = await imageOptimizer(
      {
        buffer,
        contentType: null,
        cacheControl: 'max-age=120',
        etag: 'source-etag',
      },
      { href: '/test.tiff', mimeType: 'image/webp', ...params },
      nextConfig,
      opts
    )

    expect(result).toMatchObject({
      buffer,
      contentType: 'image/tiff',
      maxAge: 120,
      etag: 'source-etag',
      upstreamEtag: 'source-etag',
    })
    expect(result.error).toBeUndefined()
  })
})
