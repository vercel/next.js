import FileSystemCache from 'next/dist/server/lib/incremental-cache/file-system-cache'
import { nodeFs } from 'next/dist/server/lib/node-fs-methods'
import {
  CachedRouteKind,
  IncrementalCacheKind,
} from 'next/dist/server/response-cache'
import { getRouteCacheKey } from 'next/dist/server/lib/route-cache-key'
import { RouteKind } from 'next/dist/server/route-kind'

describe('incremental-cache-buffer-pool', () => {
  it('keeps App Router page buffers in the memory cache out of the shared Buffer pool', async () => {
    const cache = new FileSystemCache({
      _requestHeaders: {},
      flushToDisk: false,
      fs: nodeFs,
      serverDistDir: __dirname,
      revalidatedTags: [],
      maxMemoryCacheSize: 50 * 1024 * 1024,
    })
    const key = getRouteCacheKey('/p/example', {
      kind: RouteKind.APP_PAGE,
      sourceRoute: '/p/[slug]/page',
    })
    const context = { isFallback: false, isRoutePPREnabled: true }

    // Like the RSC payload and segment data of a render: `Buffer.concat`
    // returns small results as slices of a shared pool slab.
    const rscData = Buffer.concat([Buffer.from('rsc payload')])
    const segment = Buffer.concat([Buffer.from('segment payload')])
    expect(segment.buffer.byteLength).toBeGreaterThan(segment.byteLength)

    await cache.set(
      key,
      {
        kind: CachedRouteKind.APP_PAGE,
        html: '<p>page</p>',
        rscData,
        postponed: undefined,
        headers: {},
        status: 200,
        segmentData: new Map([['/_tree', segment]]),
      },
      context
    )

    const value = (
      await cache.get(key, { kind: IncrementalCacheKind.APP_PAGE, ...context })
    )?.value
    if (value?.kind !== CachedRouteKind.APP_PAGE) {
      throw new Error('expected an App Router page entry')
    }
    const stored = [value.rscData!, ...value.segmentData!.values()]
    for (const buffer of stored) {
      expect(buffer.buffer.byteLength).toBe(buffer.byteLength)
    }
    expect(value.rscData!.toString()).toBe('rsc payload')
    expect(value.segmentData!.get('/_tree')!.toString()).toBe('segment payload')
  })
})
