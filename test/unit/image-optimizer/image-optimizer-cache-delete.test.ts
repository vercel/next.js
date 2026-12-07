/* eslint-env jest */
import { promises } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { PHASE_TEST } from 'next/constants'
import loadConfig from 'next/dist/server/config'
import { ImageOptimizerCache } from 'next/dist/server/image-optimizer'
import { resetDiskLRU } from 'next/dist/server/lib/disk-lru-cache.external'
import { CacheHandler } from 'next/dist/server/lib/incremental-cache'
import {
  CachedRouteKind,
  type CachedImageValue,
  type IncrementalCacheValue,
} from 'next/dist/server/response-cache/types'

// force require usage instead of dynamic import in jest
// x-ref: https://github.com/nodejs/node/issues/35889
process.env.__NEXT_TEST_MODE = 'jest'

const image: CachedImageValue = {
  kind: CachedRouteKind.IMAGE,
  etag: 'etag',
  upstreamEtag: 'upstream-etag',
  buffer: Buffer.from('image'),
  extension: 'webp',
}

class MapCacheHandler extends CacheHandler {
  readonly entries = new Map<string, IncrementalCacheValue | null>()

  async get(cacheKey: string) {
    if (!this.entries.has(cacheKey)) return null
    return { lastModified: Date.now(), value: this.entries.get(cacheKey) }
  }

  async set(cacheKey: string, data: IncrementalCacheValue | null) {
    this.entries.set(cacheKey, data)
  }
}

describe('ImageOptimizerCache.delete', () => {
  let distDir: string

  beforeEach(async () => {
    distDir = await promises.mkdtemp(join(tmpdir(), 'next-image-cache-'))
    resetDiskLRU()
  })

  afterEach(async () => {
    resetDiskLRU()
    await promises.rm(distDir, { recursive: true, force: true })
  })

  it('should remove the entry from the filesystem cache', async () => {
    const nextConfig = await loadConfig(PHASE_TEST, distDir)
    const cache = new ImageOptimizerCache({ distDir, nextConfig })

    await cache.set('key', image, {
      cacheControl: { revalidate: 60, expire: undefined },
    })
    expect(await cache.get('key')).toMatchObject({ value: image })

    await cache.delete('key')

    expect(await cache.get('key')).toBeNull()
    await expect(
      promises.readdir(join(distDir, 'cache', 'images'))
    ).resolves.toEqual([])
  })

  it('should make the entry a miss in a custom cache handler', async () => {
    const nextConfig = await loadConfig(PHASE_TEST, distDir)
    const cacheHandler = new MapCacheHandler({
      revalidatedTags: [],
      _requestHeaders: {},
    })
    const cache = new ImageOptimizerCache({ distDir, nextConfig, cacheHandler })

    await cache.set('key', image, {
      cacheControl: { revalidate: 60, expire: undefined },
    })
    expect(await cache.get('key')).toMatchObject({ value: image })

    await cache.delete('key')

    expect(await cache.get('key')).toBeNull()
    expect(cacheHandler.entries.get('key')).toBeNull()
  })
})
