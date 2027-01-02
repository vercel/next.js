import {
  CacheHandler,
  IncrementalCache,
} from 'next/dist/server/lib/incremental-cache'
import { CachedRouteKind } from 'next/dist/server/response-cache'
import { RouteKind } from 'next/dist/server/route-kind'

function createCache(CurCacheHandler?: typeof CacheHandler) {
  return new IncrementalCache({
    dev: false,
    requestHeaders: {},
    previewProps: {
      previewModeId: 'id',
      previewModeSigningKey: 'key',
      previewModeEncryptionKey: 'key',
    },
    prerenderManifest: {
      version: 4,
      routes: {},
      dynamicRoutes: {},
      notFoundRoutes: [],
    },
    CurCacheHandler,
  })
}

function createFetchValue(body: string) {
  return {
    kind: CachedRouteKind.FETCH as const,
    data: { headers: {}, body, status: 200, url: 'https://example.com/data' },
    revalidate: 60,
  }
}

describe('IncrementalCache set size limit', () => {
  const tooLarge = 'a'.repeat(2 * 1024 * 1024 + 1)
  const fetchContext = {
    fetchCache: true as const,
    fetchUrl: 'https://example.com/data',
  }
  let warn: jest.SpyInstance

  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warn.mockRestore()
  })

  it('does not serialize page entries, which have no size limit', async () => {
    const toJSON = jest.fn(() => ({}))
    const value = {
      kind: CachedRouteKind.PAGES as const,
      html: { toJSON } as any,
      pageData: {},
      headers: undefined,
      status: 200,
    }

    await createCache().set('/post', value, {
      route: { kind: RouteKind.PAGES, sourceRoute: '/[id]' },
      cacheControl: { revalidate: 60, expire: 120 },
    })

    expect(toJSON).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })

  it('warns about fetch entries over 2MB', async () => {
    await createCache().set('key', createFetchValue(tooLarge), fetchContext)

    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('items over 2MB can not be cached')
  })

  it('accepts fetch entries under 2MB', async () => {
    await createCache().set('key', createFetchValue('small'), fetchContext)

    expect(warn).not.toHaveBeenCalled()
  })

  it('passes fetch entries over 2MB to a custom cache handler', async () => {
    const set = jest.fn().mockResolvedValue(undefined)
    const value = createFetchValue(tooLarge)

    await createCache(
      class extends CacheHandler {
        set = set
      }
    ).set('key', value, fetchContext)

    expect(set).toHaveBeenCalledWith('key', value, fetchContext)
    expect(warn).not.toHaveBeenCalled()
  })
})
