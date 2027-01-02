/* eslint-env jest */
import { readFile } from 'fs-extra'
import { join } from 'path'
import {
  getSharp,
  imageOptimizerTransform,
  type ImageOptimizerTransformOptions,
} from 'next/experimental/image-optimizer-transform'
import { getImageEtag } from 'next/dist/server/image-optimizer/extract-etag'
import { optimizeImage } from 'next/dist/server/image-optimizer/sharp'
import { validatePngChunks } from 'next/dist/server/image-optimizer/validate-png-chunks'
import type {
  CachedRouteKind,
  IncrementalResponseCacheEntry,
} from 'next/dist/server/response-cache/types'

const getImage = (filename: string) =>
  readFile(join(__dirname, 'images', filename))

const transformOptions: ImageOptimizerTransformOptions = {
  dangerouslyAllowSVG: true,
  minimumCacheTTL: 60,
  concurrency: 1,
  operationCache: false,
  maxInputPixels: 67_108_864,
  sequentialRead: true,
  timeoutInSeconds: 6,
}

async function transform(
  filename: string,
  mimeType = 'image/webp',
  opts: ImageOptimizerTransformOptions = transformOptions
) {
  const buffer = await getImage(filename)
  return imageOptimizerTransform(
    {
      buffer,
      contentType: undefined,
      cacheControl: 'public, max-age=120',
      etag: 'source-etag',
    },
    { href: `/${filename}`, width: 64, quality: 75, mimeType },
    opts
  )
}

function transformPng(buffer: Buffer) {
  return imageOptimizerTransform(
    {
      buffer,
      contentType: undefined,
      cacheControl: null,
      etag: 'source-etag',
    },
    { href: '/test.png', width: 64, quality: 75, mimeType: 'image/webp' },
    transformOptions
  )
}

const apngWithSeparateDefaultImage =
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAAAAADRSSBWAAAACGFjVEwAAAABAAAAALQt6aAAAAALSURBVHicY2BgAAAAAwABuK06YwAAABpmY1RMAAAAAAAAAAIAAAABAAAAAAAAAAAAAQAKAAD5KbZ5AAAAD2ZkQVQAAAABeJxj+P8fAAMAAf8NGsM+AAAAAElFTkSuQmCC'

// A zero-length tEXt chunk.
const emptyTextChunk = Buffer.from('00000000744558749642c585', 'hex')

async function transformInDevelopment(
  filename: string,
  previousCacheEntry?: IncrementalResponseCacheEntry
) {
  return transformBufferInDevelopment(
    await getImage(filename),
    'source-etag',
    'image/webp',
    previousCacheEntry
  )
}

function transformBufferInDevelopment(
  buffer: Buffer,
  etag: string,
  mimeType: string,
  previousCacheEntry?: IncrementalResponseCacheEntry
) {
  // Required lazily so that the "loads without the server image optimizer
  // dependency graph" test can verify
  // `next/experimental/image-optimizer-transform` doesn't pull in
  // `server/image-optimizer` on its own.
  const { imageOptimizer } =
    require('next/dist/server/image-optimizer') as typeof import('next/dist/server/image-optimizer')
  return imageOptimizer(
    {
      buffer,
      contentType: undefined,
      cacheControl: undefined,
      etag,
    },
    { href: '/image', width: 8, quality: 70, mimeType },
    transformOptions,
    { isDev: true, silent: true, previousCacheEntry }
  )
}

describe('imageOptimizerTransform', () => {
  it('only exposes the public API', () => {
    expect(
      Object.keys(require('next/experimental/image-optimizer-transform')).sort()
    ).toEqual([
      'ImageError',
      'getMaxAge',
      'getSharp',
      'imageOptimizerTransform',
    ])
  })

  it('loads without the server image optimizer dependency graph', () => {
    const loaded = Object.keys(require.cache)
    expect(
      loaded.some((path) => /\/server\/image-optimizer\.[jt]s$/.test(path))
    ).toBe(false)
    expect(
      loaded.some((path) => path.includes('/server/response-cache/'))
    ).toBe(false)
    expect(
      loaded.some((path) => /\/server\/serve-static\.[jt]s$/.test(path))
    ).toBe(false)
    expect(
      loaded.some((path) => /\/server\/lib\/mock-request\.[jt]s$/.test(path))
    ).toBe(false)
    expect(
      loaded.some((path) => /\/server\/config-shared\.[jt]s$/.test(path))
    ).toBe(false)
    expect(
      loaded.some((path) => /\/build\/output\/log\.[jt]s$/.test(path))
    ).toBe(false)
  })

  it('transforms a png buffer', async () => {
    const result = await transform('test.png')
    expect(result.contentType).toBe('image/webp')
    expect(result.buffer.byteLength).toBeGreaterThan(0)
    expect(result.maxAge).toBe(120)
    expect(result.optimized).toBe(true)
  })

  it('optimizes a PNG with a truncated final chunk', async () => {
    const source = await getImage('test.png')
    const result = await transformBufferInDevelopment(
      source.subarray(0, -1),
      'source-etag',
      'image/webp'
    )
    expect(result.contentType).toBe('image/svg+xml')
  })

  it('optimizes a PNG with many IDAT chunks and padding after IEND', async () => {
    const source = await getImage('test.png')
    // A zero-length IDAT chunk.
    const chunk = Buffer.from('000000004944415435af061e', 'hex')
    const result = await transformPng(
      Buffer.concat([
        source.subarray(0, -12),
        Buffer.alloc(10_000 * chunk.length).fill(chunk),
        source.subarray(-12),
        Buffer.alloc(10_000 * 12),
      ])
    )
    expect(result.contentType).toBe('image/webp')
    expect(result.optimized).toBe(true)
  })

  it('rejects a PNG with more than 1,000 chunks before IDAT', async () => {
    const source = await getImage('test.png')
    const idat = source.indexOf('IDAT') - 4
    await expect(
      transformPng(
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
    const source = Buffer.from(apngWithSeparateDefaultImage, 'base64')
    const readChunk = jest.spyOn(source, 'readUInt32BE')
    validatePngChunks(source)
    expect(readChunk).toHaveBeenLastCalledWith(source.indexOf('IDAT'))
    readChunk.mockRestore()

    const result = await transformPng(source)
    expect(result.contentType).toBe('image/webp')
    expect(result.optimized).toBe(true)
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
      transformPng(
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

  it('transforms with default options', async () => {
    const result = await transform('test.png', 'image/webp', {})
    expect(result.contentType).toBe('image/webp')
    expect(result.maxAge).toBe(120)
    expect(result.optimized).toBe(true)
    await expect(transform('test.svg', 'image/webp', {})).rejects.toMatchObject(
      { statusCode: 400 }
    )
  })

  it.each([undefined, true, false])(
    'encodes JPEGs with mozjpeg=%s',
    async (mozjpeg) => {
      const result = await transform('test.jpg', 'image/jpeg', {
        ...transformOptions,
        mozjpeg,
      })
      expect(result.error).toBeUndefined()
      expect(result.contentType).toBe('image/jpeg')
      const sharp = getSharp(1, false)
      expect(await sharp(result.buffer).metadata()).toMatchObject({
        format: 'jpeg',
        width: 64,
        isProgressive: mozjpeg ?? true,
      })
    }
  )

  describe('with safeImageOptimization', () => {
    const safeOptions: ImageOptimizerTransformOptions = {
      ...transformOptions,
      safeImageOptimization: true,
    }

    it('passes through an APNG with a separate default image', async () => {
      const source = Buffer.from(apngWithSeparateDefaultImage, 'base64')
      const logger = { error: jest.fn(), warnOnce: jest.fn() }
      const result = await imageOptimizerTransform(
        {
          buffer: source,
          contentType: undefined,
          cacheControl: 'public, max-age=120',
          etag: 'source-etag',
        },
        { href: '/test.png', width: 64, quality: 75, mimeType: 'image/webp' },
        { ...safeOptions, logger }
      )
      expect(result).toEqual({
        buffer: source,
        contentType: 'image/png',
        maxAge: 120,
        etag: 'source-etag',
        upstreamEtag: 'source-etag',
        optimized: false,
      })
      expect(logger.warnOnce).toHaveBeenCalledWith(
        expect.stringContaining('"/test.png" is an animated image')
      )
    })

    it.each([undefined, true, false])(
      'encodes JPEGs with mozjpeg=%s',
      async (mozjpeg) => {
        const result = await transform('test.jpg', 'image/jpeg', {
          ...safeOptions,
          mozjpeg,
        })
        expect(result.error).toBeUndefined()
        expect(result.contentType).toBe('image/jpeg')
        const sharp = getSharp(1, false)
        expect(await sharp(result.buffer).metadata()).toMatchObject({
          format: 'jpeg',
          width: 64,
        })
        // sharp's `isProgressive` is true for any JPEG with multiple scans,
        // which includes nsio's baseline output, so look for the progressive
        // (SOF2) marker instead.
        expect(result.buffer.includes(Buffer.from([0xff, 0xc2]))).toBe(
          mozjpeg ?? true
        )
      }
    )

    it('passes svg input through with dangerouslyAllowSVG', async () => {
      const source = await getImage('test.svg')
      const result = await transform('test.svg', 'image/webp', safeOptions)
      expect(result.error).toBeUndefined()
      expect(result.optimized).toBe(false)
      expect(result.buffer).toEqual(source)
      expect(result.contentType).toBe('image/svg+xml')
    })

    // SVG is only decoded if `detectContentType()` misidentifies it (type
    // confusion), and `imageOptimizerTransform()` passes real SVGs through, so
    // this calls `nsioOptimizeImage()` directly.
    it('rejects svg input', async () => {
      const { nsioOptimizeImage } =
        require('next/dist/server/image-optimizer/nsio') as typeof import('next/dist/server/image-optimizer/nsio')
      await expect(
        nsioOptimizeImage({
          buffer: await getImage('test.svg'),
          contentType: 'image/png',
          quality: 75,
          width: 64,
          timeoutInSeconds: 6,
        })
      ).rejects.toMatchObject({ code: 'ERR_UNSUPPORTED_FORMAT' })
    })

    it.each([
      ['test.png', 'image/webp', 'webp'],
      ['test.jpg', 'image/jpeg', 'jpeg'],
      ['test.avif', 'image/png', 'png'],
      ['test.gif', '', 'gif'],
    ])('transforms %s with mimeType %p', async (filename, mimeType, format) => {
      const result = await transform(filename, mimeType, safeOptions)
      expect(result.error).toBeUndefined()
      expect(result.contentType).toBe(`image/${format}`)
      const sharp = getSharp(1, false)
      expect(await sharp(result.buffer).metadata()).toMatchObject({
        format,
        width: 64,
      })
    })

    it('falls back to the upstream image for avif output', async () => {
      const source = await getImage('test.png')
      const result = await transform('test.png', 'image/avif', safeOptions)
      expect(result.error).toBeDefined()
      expect(result.buffer).toEqual(source)
      expect(result.contentType).toBe('image/png')
    })

    // nsio doesn't support avif output, so this tells nsio and sharp apart.
    it.each([
      [undefined, false],
      [true, true],
      [false, false],
    ])(
      'with safeImageOptimization=%p, uses nsio: %p',
      async (safeImageOptimization, usesNsio) => {
        const result = await transform('test.png', 'image/avif', {
          ...transformOptions,
          safeImageOptimization,
        })
        if (usesNsio) {
          expect(result.error).toBeDefined()
          expect(result.contentType).toBe('image/png')
        } else {
          expect(result.error).toBeUndefined()
          expect(result.contentType).toBe('image/avif')
        }
      }
    )
  })

  it('preserves the source format when no output format is requested', async () => {
    const result = await transform('test.png', '')
    expect(result.contentType).toBe('image/png')
  })

  it('transforms an avif source', async () => {
    const source = await getImage('test.avif')
    const result = await transform('test.avif')
    expect(result.buffer).not.toEqual(source)
    expect(result.contentType).toBe('image/webp')
  })

  it('downlevels an avif source when no output format is requested', async () => {
    const result = await transform('test.avif', '')
    expect(result.contentType).toBe('image/jpeg')
  })

  it('passes through an avif source over a quarter of maxInputPixels', async () => {
    // One pixel row over 67,108,864 / 4 = 4,096 x 4,096, and under 600 bytes.
    // 8-bit 4:2:0 keeps the encode at ~250 MB above baseline RSS (10- or
    // 12-bit needs ~600 MB). The pixel limit rejects it before libheif
    // decodes it.
    const buffer = await getSharp(
      1,
      false
    )({
      create: { width: 4096, height: 4097, channels: 3, background: '#000' },
    })
      .avif({ bitdepth: 8, chromaSubsampling: '4:2:0', effort: 0 })
      .toBuffer()

    const result = await imageOptimizerTransform(
      {
        buffer,
        contentType: undefined,
        cacheControl: null,
        etag: 'source-etag',
      },
      { href: '/huge.avif', width: 64, quality: 75, mimeType: 'image/webp' },
      transformOptions
    )

    expect(result.optimized).toBe(false)
    expect(result.buffer).toBe(buffer)
    expect(result.contentType).toBe('image/avif')
    expect(String(result.error)).toContain('exceeds pixel limit')
  })

  it('generates blur placeholders in development', async () => {
    const result = await transformInDevelopment('test.png')
    expect(result.contentType).toBe('image/svg+xml')
    expect(result.buffer.toString()).toContain('<svg')
  })

  it('generates blur placeholders when optimization does not change the image', async () => {
    // An image already encoded with the blur settings round-trips through
    // sharp unchanged, so its optimized etag matches its upstream etag.
    const encode = (buffer: Buffer) =>
      optimizeImage({
        buffer,
        contentType: 'image/png',
        quality: 70,
        width: 8,
        timeoutInSeconds: 7,
      })
    const source = await encode(await encode(await getImage('test.png')))
    expect(await encode(source)).toEqual(source)

    const etag = getImageEtag(source)
    const result = await transformBufferInDevelopment(source, etag, 'image/png')
    expect(result.contentType).toBe('image/svg+xml')
    expect(result.buffer.toString()).toContain('<svg')
  })

  it.each([
    ['test.svg', 'image/svg+xml'],
    ['test.tiff', 'image/tiff'],
  ])(
    'does not generate blur placeholders for %s',
    async (filename, contentType) => {
      const source = await getImage(filename)
      const result = await transformInDevelopment(filename)
      expect(result.buffer).toEqual(source)
      expect(result.contentType).toBe(contentType)
    }
  )

  it('reuses a previous cache entry without generating a blur placeholder', async () => {
    const previousBuffer = Buffer.from('previous image')
    const result = await transformInDevelopment('test.png', {
      value: {
        kind: 'IMAGE' as CachedRouteKind.IMAGE,
        buffer: previousBuffer,
        etag: 'optimized-etag',
        upstreamEtag: 'source-etag',
        extension: 'webp',
      },
      cacheControl: { revalidate: 90, expire: undefined },
    })
    expect(result.buffer).toEqual(previousBuffer)
    expect(result.contentType).toBe('image/webp')
    expect(result.maxAge).toBe(90)
  })

  it.each([
    ['test.svg', 'image/svg+xml'],
    ['test.tiff', 'image/tiff'],
  ])('bypasses %s buffers', async (filename, contentType) => {
    const source = await getImage(filename)
    const result = await transform(filename)
    expect(result).toMatchObject({
      buffer: source,
      contentType,
      maxAge: 120,
      etag: 'source-etag',
      upstreamEtag: 'source-etag',
      optimized: false,
    })
    expect(result.error).toBeUndefined()
  })

  it('blocks tiff loading in sharp', async () => {
    const sharp = getSharp(1, false)
    const source = await getImage('test.tiff')
    await expect(sharp(source).metadata()).rejects.toThrow()
  })

  it('bypasses animated buffers', async () => {
    const source = await getImage('animated.webp')
    const result = await transform('animated.webp')
    expect(result.buffer).toEqual(source)
    expect(result.contentType).toBe('image/webp')
    expect(result.optimized).toBe(false)
  })

  it('rejects disallowed svg buffers', async () => {
    await expect(
      imageOptimizerTransform(
        {
          buffer: await getImage('test.svg'),
          contentType: undefined,
          cacheControl: undefined,
          etag: 'source-etag',
        },
        { href: '/test.svg', width: 64, quality: 75, mimeType: 'image/webp' },
        { ...transformOptions, dangerouslyAllowSVG: false }
      )
    ).rejects.toMatchObject({ statusCode: 400 })
  })

  it('rejects unrecognized buffers', async () => {
    await expect(
      imageOptimizerTransform(
        {
          buffer: Buffer.from('not an image'),
          contentType: undefined,
          cacheControl: undefined,
          etag: 'source-etag',
        },
        { href: '/bad', width: 64, quality: 75, mimeType: 'image/webp' },
        transformOptions
      )
    ).rejects.toMatchObject({ statusCode: 400 })
  })
})
