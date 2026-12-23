import { randomUUID } from 'node:crypto'
import http from 'node:http'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

function rawHttpGet(
  baseUrl: string,
  rawPath: string
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(baseUrl)
    const req = http.request(
      {
        host: parsed.hostname,
        port: Number(parsed.port),
        path: rawPath,
        method: 'GET',
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () =>
          resolve({
            status: res.statusCode || 0,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        )
      }
    )
    req.on('error', reject)
    req.end()
  })
}

describe('app-route-response-delivery', () => {
  const { next, isNextDeploy } = nextTestSetup({
    files: __dirname,
  })

  it('delivers buffered NextResponse.json with expected status, headers, and HEAD handling', async () => {
    const getRes = await next.fetch('/api/buffered-json')
    expect(getRes.status).toBe(201)
    expect(getRes.headers.get('content-type')).toContain('application/json')
    expect(getRes.headers.get('x-custom')).toBe('buffered')
    expect(await getRes.json()).toEqual({ ok: true, count: 42 })

    const headRes = await next.fetch('/api/buffered-json', { method: 'HEAD' })
    expect(headRes.status).toBe(201)
    expect(headRes.headers.get('content-type')).toContain('application/json')
    expect(await headRes.text()).toBe('')
  })

  it('preserves inherited status, statusText, and headers when NextResponse.json receives a Response as init', async () => {
    const res = await next.fetch('/api/json-from-response')
    expect(res.status).toBe(422)
    // The deployment proxy can replace the HTTP/1.1 reason phrase.
    if (!isNextDeploy) {
      expect(res.statusText).toBe('Unprocessable Entity')
    }
    expect(res.headers.get('x-upstream')).toBe('preserved')
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(await res.json()).toEqual({ error: 'invalid_payload' })
  })

  it('emits Set-Cookie from lazy NextResponse.cookies without leaking x-middleware-set-cookie', async () => {
    const res = await next.fetch('/api/buffered-cookies')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ withCookies: true })
    expect(res.headers.get('x-middleware-set-cookie')).toBeNull()
    const cookies = res.headers.getSetCookie()
    expect(cookies.some((c) => c.startsWith('session=abc123'))).toBe(true)
    expect(cookies.some((c) => c.startsWith('theme=dark'))).toBe(true)
  })

  it('delivers the body when response.body was accessed before returning NextResponse.json', async () => {
    const res = await next.fetch('/api/body-accessed')
    expect(res.status).toBe(200)
    expect(res.headers.get('x-had-stream')).toBe('true')
    expect(await res.json()).toEqual({ fallback: 'streamed' })
  })

  it('sends the public body of a subclass and supports frozen responses', async () => {
    const override = await next.fetch('/api/body-accessed?mode=override')
    expect(override.status).toBe(200)
    expect(await override.text()).toBe('formatted')
    const frozen = await next.fetch('/api/body-accessed?mode=frozen')
    expect(frozen.status).toBe(200)
    expect(await frozen.text()).toBe('bytes')
  })

  it('reads a JSON status getter only once', async () => {
    const res = await next.fetch('/api/json-from-response?getter=1')
    expect(res.status).toBe(422)
    expect(await res.json()).toEqual({ error: 'invalid_payload' })
  })

  it('streams multi-chunk ReadableStream responses with Set-Cookie headers', async () => {
    const res = await next.fetch('/api/stream')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/plain')
    expect(await res.text()).toBe('chunk-1:chunk-2')
    const cookies = res.headers.getSetCookie()
    expect(cookies.some((c) => c.startsWith('stream_a=1'))).toBe(true)
    expect(cookies.some((c) => c.startsWith('stream_b=2'))).toBe(true)
  })

  it('preserves req.url when req.nextUrl and req.headers are mutated on lazy NextRequest', async () => {
    const res = await next.fetch('/api/lazy-next-url?foo=bar')
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.originalPathname).toBe('/api/lazy-next-url')
    expect(data.originalSearch).toBe('?foo=bar')
    expect(data.mutatedPathname).toBe('/mutated-path')
    expect(new URL(data.url).pathname).toBe('/api/lazy-next-url')
    expect(new URL(data.url).search).toBe('?foo=bar')
  })

  it('delivers gzip-compressed buffered NextResponse.json with pending revalidation', async () => {
    const res = await next.fetch('/api/revalidation-buffered', {
      headers: { 'accept-encoding': 'gzip' },
    })
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.revalidated).toBe(true)
    expect(data.padding).toBe('x'.repeat(2048))
  })

  it('delivers retained headers and cookies mutations made after NextResponse.clone()', async () => {
    const res = await next.fetch('/api/cloned-headers')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ retained: true })
    expect(res.headers.get('x-after-clone')).toBe('live')
    expect(res.headers.get('x-clone-had-after')).toBe('null')
    expect(res.headers.get('x-clone-cookie-count')).toBe('1')
    const cookies = res.headers.getSetCookie()
    expect(cookies.some((c) => c.startsWith('before_clone=1'))).toBe(true)
    expect(cookies.some((c) => c.startsWith('after_clone=2'))).toBe(true)
  })

  it('handles warm dynamic App Routes (including encoded params and dot segments) and cold TLA unstable_cache', async () => {
    const dynRes = await next.fetch('/api/dynamic/hello?q=1')
    expect(dynRes.status).toBe(200)
    expect(await dynRes.json()).toEqual({ slug: 'hello', query: '1' })

    const pctParamRes = await next.fetch('/api/dynamic/100%25?q=2')
    expect(pctParamRes.status).toBe(200)
    expect(await pctParamRes.json()).toEqual({ slug: '100%', query: '2' })

    // Send a raw dot-segment request path without client-side URL normalization
    // so the server actually exercises its dot-segment URL parsing path.
    if (!isNextDeploy) {
      const dotSegRes = await rawHttpGet(
        next.url,
        '/api/other/../dynamic/world?q=3'
      )
      expect(dotSegRes.status).toBe(200)
      expect(JSON.parse(dotSegRes.body)).toEqual({ slug: 'world', query: '3' })
    }

    const tlaCacheRes = await next.fetch('/api/tla-unstable-cache')
    expect(tlaCacheRes.status).toBe(200)
    expect(await tlaCacheRes.json()).toEqual({ cachedAtInit: true })
  })

  it('flushes detached revalidateTag calls before response close on 204 App Route responses', async () => {
    const key = randomUUID()
    const readCached = async () => {
      const res = await next.fetch(`/api/revalidation-204?read=1&key=${key}`)
      expect(res.status).toBe(200)
      return (await res.json()) as { value: string }
    }

    const first = await readCached()
    const second = await readCached()
    expect(second.value).toBe(first.value)

    // Trigger detached revalidateTag() after the 204 handler returns, before close.
    const reval204Res = await next.fetch(`/api/revalidation-204?key=${key}`)
    expect(reval204Res.status).toBe(204)
    expect(await reval204Res.text()).toBe('')

    await retry(async () => {
      const after = await readCached()
      expect(after.value).not.toBe(first.value)
    })
  })

  it('assimilates foreign-realm Promises and custom thenables returned by non-async App Route handlers', async () => {
    // Hit each variant twice so both cold and warm untraced fast paths are exercised.
    for (let i = 0; i < 2; i++) {
      const foreignRes = await next.fetch(
        '/api/non-native-promise?kind=foreign'
      )
      expect(foreignRes.status).toBe(201)
      expect(await foreignRes.json()).toEqual({ source: 'foreign-promise' })

      const thenableRes = await next.fetch(
        '/api/non-native-promise?kind=thenable'
      )
      expect(thenableRes.status).toBe(202)
      expect(await thenableRes.json()).toEqual({ source: 'custom-thenable' })

      const notFoundRes = await next.fetch(
        '/api/non-native-promise?kind=foreign-not-found'
      )
      expect(notFoundRes.status).toBe(404)
    }
  })

  it('resolves optional catch-all App Route params for root and nested segments', async () => {
    for (let i = 0; i < 2; i++) {
      const rootRes = await next.fetch('/api/optional')
      expect(rootRes.status).toBe(200)
      expect(await rootRes.json()).toEqual({ slug: null })

      const segRes = await next.fetch('/api/optional/a/b')
      expect(segRes.status).toBe(200)
      expect(await segRes.json()).toEqual({ slug: ['a', 'b'] })
    }
  })
})
