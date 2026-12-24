// this file must not use the edge-runtime env setup
// so that we test node runtime properly
import { expectTypeOf } from 'expect-type'
import { NextURL } from 'next/dist/server/web/next-url'
import util from 'node:util'
import { EventEmitter } from 'node:events'
import type { IncomingMessage } from 'node:http'
import type { Writable } from 'node:stream'
import {
  NextRequest,
  createLazyNodeNextRequest,
} from 'next/dist/server/web/spec-extension/request'
import {
  NextRequestAdapter,
  signalFromNodeResponse,
} from 'next/dist/server/web/spec-extension/adapters/next-request'
import { NodeNextRequest } from 'next/dist/server/base-http/node'
import { addRequestMeta } from 'next/dist/server/request-meta'

it('should have 1 required parameter for constructor', () => {
  expect(NextRequest.length).toBe(1)
})

it('should allow the 2nd parameter to be undefined', () => {
  const request = new NextRequest('https://vercel.com')
  expectTypeOf(request).toMatchTypeOf<NextRequest>()

  expect(new NextRequest('https://vercel.com')).toHaveProperty(
    'nextUrl.pathname',
    '/'
  )
})

it('should clone Request with headers', () => {
  const request = new Request('https://example.com', {
    headers: { 'x-foo': 'bar' },
  })

  const nextRequest = new NextRequest(request)

  expect(Object.fromEntries(nextRequest.headers)).toEqual(
    Object.fromEntries(request.headers)
  )

  // Second argument should override headers
  const headers = new Headers({ 'x-header': 'some header' })
  const nextRequest2 = new NextRequest(request, { headers })

  expect(Object.fromEntries(nextRequest2.headers)).toEqual(
    Object.fromEntries(headers)
  )
})

it('should handle Request with body', () => {
  let nextRequest = new NextRequest('https://example.com', {
    body: new ReadableStream(),
    method: 'POST',
  })
  expect(nextRequest.body).toBeTruthy()
  expect(nextRequest.method).toBe('POST')

  const request = new Request('https://example.com', {
    body: new ReadableStream(),
    method: 'POST',
    // @ts-expect-error this exists but not in type
    duplex: 'half',
  })

  nextRequest = new NextRequest(request)

  expect(nextRequest.body).toBeTruthy()
  expect(nextRequest.method).toBe('POST')
})

it('preserves url when nextUrl is mutated before the first url read', () => {
  const req = new NextRequest('https://example.com/original?a=1')
  const nextUrl = req.nextUrl
  nextUrl.pathname = '/mutated'
  expect(req.nextUrl).toBe(nextUrl)
  expect(req.url).toBe('https://example.com/original?a=1')
})

it('uses the original host header to resolve the domain locale', () => {
  const domain = { domain: 'fr.example.com', defaultLocale: 'fr' }
  const req = new NextRequest('https://example.com/fr/page', {
    headers: { host: 'fr.example.com:8080' },
    nextConfig: {
      i18n: { locales: ['en', 'fr'], defaultLocale: 'en', domains: [domain] },
    },
  })
  req.headers.set('host', 'example.com')

  expect(req.nextUrl.domainLocale).toEqual(domain)
  expect(req.url).toBe('https://example.com/page')
})

it('uses the base path and default locale from construction', () => {
  const nextConfig = {
    basePath: '/shop',
    i18n: { locales: ['en', 'nl'], defaultLocale: 'en' },
  }
  const req = new NextRequest('https://example.com/shop/en/page', {
    nextConfig,
  })
  nextConfig.basePath = '/other'
  nextConfig.i18n.defaultLocale = 'nl'

  expect(req.url).toBe('https://example.com/shop/page')
  expect(req.nextUrl.basePath).toBe('/shop')
  expect(req.nextUrl.defaultLocale).toBe('en')
  expect(req.nextUrl.pathname).toBe('/page')
})

it('keeps url independent of a nextUrl override in either access order', () => {
  class CustomRequest extends NextRequest {
    get nextUrl() {
      const url = super.nextUrl.clone()
      url.pathname = '/custom'
      return url
    }
  }

  const url = 'https://example.com/original'
  const urlFirst = new CustomRequest(url)
  expect(urlFirst.url).toBe(url)
  expect(urlFirst.nextUrl.pathname).toBe('/custom')

  const nextUrlFirst = new CustomRequest(url)
  expect(nextUrlFirst.nextUrl.pathname).toBe('/custom')
  expect(nextUrlFirst.url).toBe(url)
})

it('serializes the normalized url lazily and only once when read first', () => {
  const serialize = jest.spyOn(NextURL.prototype, 'toString')
  try {
    const req = new NextRequest('https://127.0.0.1/page')
    expect(serialize).not.toHaveBeenCalled()
    expect(req.url).toBe('https://localhost/page')
    expect(req.nextUrl.pathname).toBe('/page')
    expect(req.url).toBe('https://localhost/page')
    expect(serialize).toHaveBeenCalledTimes(1)
  } finally {
    serialize.mockRestore()
  }
})

it('preserves lazy Node NextRequest headers identity, cookies sync, and util.inspect across materialization', async () => {
  const fakeReq = {
    method: 'GET',
    headers: { host: 'example.com', cookie: 'a=1', 'x-init': 'yes' },
  } as unknown as IncomingMessage
  const req = createLazyNodeNextRequest(
    fakeReq,
    null,
    'https://example.com/api',
    () => new AbortController().signal
  )

  const headersRef = req.headers
  expect(headersRef.get('x-init')).toBe('yes')
  expect(req.cookies.get('a')?.value).toBe('1')
  expect(util.inspect(headersRef)).toContain('x-init')
  expect(util.inspect(req)).toContain('https://example.com/api')

  // Materialize via clone() and verify earlier headersRef and cookies stay live
  const cloned = req.clone()
  expect(cloned.headers.get('x-init')).toBe('yes')

  headersRef.set('x-after', 'live')
  req.cookies.set('b', '2')
  expect(req.headers).toBe(headersRef)
  expect(req.headers.get('x-after')).toBe('live')
  expect(req.headers.get('cookie')).toContain('b=2')
  expect(req.clone().headers.get('x-after')).toBe('live')
})

it('supports every Request.prototype getter (including duplex, isReloadNavigation, isHistoryNavigation) on lazy Node NextRequest', () => {
  const fakeReq = {
    method: 'GET',
    headers: { host: 'example.com' },
  } as unknown as IncomingMessage
  const lazyReq = createLazyNodeNextRequest(
    fakeReq,
    null,
    'https://example.com/api',
    () => new AbortController().signal
  )
  const nativeReq = new NextRequest('https://example.com/api', {
    headers: { host: 'example.com' },
  })

  expect((lazyReq as unknown as Record<string, unknown>).duplex).toBe(
    (nativeReq as unknown as Record<string, unknown>).duplex
  )
  expect(
    (lazyReq as unknown as Record<string, unknown>).isReloadNavigation
  ).toBe((nativeReq as unknown as Record<string, unknown>).isReloadNavigation)
  expect(
    (lazyReq as unknown as Record<string, unknown>).isHistoryNavigation
  ).toBe((nativeReq as unknown as Record<string, unknown>).isHistoryNavigation)

  for (const key of Object.getOwnPropertyNames(Request.prototype)) {
    const desc = Object.getOwnPropertyDescriptor(Request.prototype, key)
    if (!desc?.get) continue
    expect(
      () => (lazyReq as unknown as Record<string, unknown>)[key]
    ).not.toThrow()
  }
})

it('preserves lazy Node NextRequest signal identity and abort propagation across materialization', () => {
  const controller = new AbortController()
  const fakeReq = {
    method: 'GET',
    headers: { host: 'example.com' },
  } as unknown as IncomingMessage
  const req = createLazyNodeNextRequest(
    fakeReq,
    null,
    'https://example.com/api',
    () => controller.signal
  )

  const signalBefore = req.signal
  let abortCount = 0
  const onAbort = () => {
    abortCount++
  }
  signalBefore.addEventListener('abort', onAbort)

  // Materialize via clone() and verify req.signal keeps the exact same AbortSignal identity
  const cloned = req.clone()
  expect(req.signal).toBe(signalBefore)

  // Listeners registered before materialization can still be removed via req.signal
  req.signal.removeEventListener('abort', onAbort)

  let postCloneAborted = false
  req.signal.addEventListener('abort', () => {
    postCloneAborted = true
  })
  controller.abort('client-disconnected')

  expect(abortCount).toBe(0)
  expect(postCloneAborted).toBe(true)
  expect(req.signal.aborted).toBe(true)
  expect(cloned.signal.aborted).toBe(true)

  // When materialization happens before req.signal is read, signal identity still stays stable
  const controller2 = new AbortController()
  const req2 = createLazyNodeNextRequest(
    fakeReq,
    null,
    'https://example.com/api',
    () => controller2.signal
  )
  req2.clone()
  const s1 = req2.signal
  const s2 = req2.signal
  expect(s2).toBe(s1)
})

it('matches eager URL resolution, method normalization, header formatting, and closed-response signals on lazy Node NextRequest', () => {
  const urlCases = [
    { url: '//evil.com/path', initURL: 'http://localhost:3000/start' },
    { url: '/api/test', initURL: 'http://localhost:3000?foo=bar' },
    { url: '/api/test', initURL: 'http://localhost:3000#frag' },
    { url: '/a/../b', initURL: 'http://localhost:3000/start' },
    { url: '/api/test', initURL: 'http://LOCALHOST:80/start' },
  ]

  for (const tc of urlCases) {
    const rawE = {
      url: tc.url,
      method: 'get',
      headers: { host: 'localhost:3000' },
    } as unknown as IncomingMessage
    const rawL = {
      url: tc.url,
      method: 'get',
      headers: { host: 'localhost:3000' },
    } as unknown as IncomingMessage
    addRequestMeta(rawE, 'initURL', tc.initURL)
    addRequestMeta(rawL, 'initURL', tc.initURL)
    const res = Object.assign(new EventEmitter(), {
      errored: null,
      destroyed: false,
      closed: false,
      writableFinished: false,
    }) as unknown as Writable

    const eager = NextRequestAdapter.fromNodeNextRequest(
      new NodeNextRequest(rawE),
      signalFromNodeResponse(res)
    )
    const lazy = NextRequestAdapter.fromNodeNextRequestLazy(
      new NodeNextRequest(rawL),
      res
    )
    expect(lazy.url).toBe(eager.url)
    expect(lazy.nextUrl.pathname).toBe(eager.nextUrl.pathname)
    expect(lazy.method).toBe('GET')
  }

  // Array cookie join uses '; ', values trim OWS / coerce strings, forEach passes req.headers as parent
  const lazyHdrReq = createLazyNodeNextRequest(
    {
      method: 'post',
      headers: {
        cookie: ['a=1', 'b=2'],
        'x-pad': '  hello  ',
        'x-num': 42,
      },
    } as unknown as IncomingMessage,
    null,
    'http://localhost:3000/api',
    () => new AbortController().signal
  )
  expect(lazyHdrReq.method).toBe('POST')
  expect(lazyHdrReq.headers.get('cookie')).toBe('a=1; b=2')
  expect(lazyHdrReq.headers.get('x-pad')).toBe('hello')
  expect(lazyHdrReq.headers.get('x-num')).toBe('42')
  let parentArg: Headers | undefined
  lazyHdrReq.headers.forEach((_v, _k, parent) => {
    parentArg = parent
  })
  expect(parentArg).toBe(lazyHdrReq.headers)

  // Already-closed response (before writableFinished) immediately returns an aborted signal
  const closedRes = Object.assign(new EventEmitter(), {
    errored: null,
    destroyed: false,
    closed: true,
    writableFinished: false,
  }) as unknown as Writable
  expect(signalFromNodeResponse(closedRes).aborted).toBe(true)
})
