/* eslint-env jest */
import { createHash } from 'crypto'
import { promises } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ImageOptimizerCache } from 'next/dist/server/image-optimizer'
import {
  CacheHandler,
  type CacheHandlerValue,
} from 'next/dist/server/lib/incremental-cache'
import { resetDiskLRU } from 'next/dist/server/lib/disk-lru-cache.external'
import {
  CachedRouteKind,
  type CachedImageValue,
  type IncrementalCacheValue,
} from 'next/dist/server/response-cache/types'
import type { NextConfigRuntime } from 'next/dist/server/config-shared'
import { imageConfigDefault } from 'next/dist/shared/lib/image-config'
import type { IncomingMessage } from 'http'

const minimumCacheTTL = 14400

const value: CachedImageValue = {
  kind: CachedRouteKind.IMAGE,
  buffer: Buffer.from('image'),
  etag: 'etag',
  upstreamEtag: 'upstream-etag',
  extension: 'png',
}

class MemoryCacheHandler extends CacheHandler {
  entries = new Map<string, CacheHandlerValue>()

  async get(key: string) {
    return this.entries.get(key) ?? null
  }

  async set(key: string, data: IncrementalCacheValue | null) {
    this.entries.set(key, { value: data, lastModified: Date.now() })
  }
}

describe('ImageOptimizerCache.getCacheKey', () => {
  it('hashes the versioned image parameters as a JSON array', () => {
    const cacheKey = ImageOptimizerCache.getCacheKey({
      href: '/images/product-1.png',
      width: 640,
      quality: 75,
      mimeType: 'image/webp',
    })

    expect(cacheKey).toBe(
      createHash('sha256')
        .update('[5,"/images/product-1.png",640,75,"image/webp"]')
        .digest('base64url')
    )
  })
})

describe('ImageOptimizerCache', () => {
  let distDir: string

  beforeEach(async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
    distDir = await promises.mkdtemp(join(tmpdir(), 'next-image-cache-'))
    resetDiskLRU()
  })

  afterEach(async () => {
    jest.useRealTimers()
    resetDiskLRU()
    await promises.rm(distDir, { recursive: true, force: true })
  })

  describe.each(['filesystem', 'custom cache handler'])('%s', (backend) => {
    function makeCache() {
      return new ImageOptimizerCache({
        distDir,
        nextConfig: {
          images: { minimumCacheTTL },
          experimental: { isrFlushToDisk: true },
        } as NextConfigRuntime,
        cacheHandler:
          backend === 'filesystem'
            ? undefined
            : new MemoryCacheHandler({
                revalidatedTags: [],
                _requestHeaders: {},
              }),
      })
    }

    it('applies minimumCacheTTL to a regular write', async () => {
      const cache = makeCache()
      await cache.set('key', value, {
        cacheControl: { revalidate: 60, expire: undefined },
      })

      jest.setSystemTime(Date.now() + 61_000)
      expect(await cache.get('key')).toMatchObject({ isStale: false })

      jest.setSystemTime(Date.now() + minimumCacheTTL * 1000)
      expect(await cache.get('key')).toMatchObject({ isStale: true })
    })

    it('keeps the retry window of an entry retained after a failed revalidation', async () => {
      const cache = makeCache()
      await cache.set('key', value, {
        cacheControl: { revalidate: 30, expire: undefined },
        isRetainedAfterFailure: true,
      })
      expect(await cache.get('key')).toMatchObject({ isStale: false })

      jest.setSystemTime(Date.now() + 31_000)
      expect(await cache.get('key')).toMatchObject({
        isStale: true,
        cacheControl: { revalidate: 30 },
      })
    })
  })

  describe('validateParams', () => {
    // Load the source module so these tests exercise the current code
    // without a rebuild of `next/dist`; the `next/dist` declaration types it.
    const {
      ImageOptimizerCache: SourceImageOptimizerCache,
    }: typeof import('next/dist/server/image-optimizer') = require('../../../packages/next/src/server/image-optimizer')
    const nextConfig = { images: imageConfigDefault } as NextConfigRuntime
    const req = { headers: {} } as IncomingMessage

    it.each(['/%zz', '/%', '/_next/%E0%A4%A'])(
      'returns an error for the malformed relative url %s',
      (url) => {
        expect(
          SourceImageOptimizerCache.validateParams(
            req,
            { url, w: '64', q: '75' },
            nextConfig,
            false
          )
        ).toEqual({ errorMessage: '"url" parameter is invalid' })
      }
    )

    it('still rejects an encoded recursive url', () => {
      expect(
        SourceImageOptimizerCache.validateParams(
          req,
          { url: '/%5Fnext/image', w: '64', q: '75' },
          nextConfig,
          false
        )
      ).toEqual({ errorMessage: '"url" parameter cannot be recursive' })
    })
  })
})
