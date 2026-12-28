import { IncomingMessage, ServerResponse } from 'http'
import { Socket } from 'net'
import { getResponseCacheControlHeader } from 'next/dist/server/lib/cache-control'

const PRIVATE_CACHE_CONTROL =
  'private, no-cache, no-store, max-age=0, must-revalidate'

function createResponse() {
  return new ServerResponse(new IncomingMessage(new Socket()))
}

describe('getResponseCacheControlHeader', () => {
  const cacheControls = [
    {
      name: 'static',
      cacheControl: { revalidate: false, expire: undefined },
      expected: 's-maxage=31536000',
    },
    {
      name: 'ISR',
      cacheControl: { revalidate: 60, expire: 300 },
      expected: 's-maxage=60, stale-while-revalidate=240',
    },
    {
      name: 'dynamic',
      cacheControl: { revalidate: 0, expire: undefined },
      expected: PRIVATE_CACHE_CONTROL,
    },
  ] as const

  it.each(cacheControls)(
    'uses the cache control of a $name response without cookies',
    ({ cacheControl, expected }) => {
      const res = createResponse()
      res.setHeader('X-Custom', 'value')

      expect(getResponseCacheControlHeader(res, cacheControl)).toBe(expected)
    }
  )

  it.each(cacheControls)(
    'returns a private header for a $name response with a cookie',
    ({ cacheControl }) => {
      const res = createResponse()
      res.setHeader('Set-Cookie', 'session=user-a')

      expect(getResponseCacheControlHeader(res, cacheControl)).toBe(
        PRIVATE_CACHE_CONTROL
      )
    }
  )

  it('detects multiple cookies and ignores the header name casing', () => {
    const res = createResponse()
    res.setHeader('set-cookie', ['session=user-a', 'theme=dark'])

    expect(
      getResponseCacheControlHeader(res, {
        revalidate: false,
        expire: undefined,
      })
    ).toBe(PRIVATE_CACHE_CONTROL)
  })

  it('uses the cache control again after the cookie was removed', () => {
    const res = createResponse()
    res.setHeader('Set-Cookie', 'session=user-a')
    res.removeHeader('Set-Cookie')

    expect(
      getResponseCacheControlHeader(res, { revalidate: 60, expire: undefined })
    ).toBe('s-maxage=60')
  })
})
