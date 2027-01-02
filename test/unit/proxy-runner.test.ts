import { parseUrl } from 'next/dist/shared/lib/router/utils/parse-url'
import { createRequestResponseMocks } from 'next/dist/server/lib/mock-request'
import { getProxyOutcome } from 'next/dist/server/lib/router-utils/proxy-outcome'
import { runProxy } from 'next/dist/server/lib/router-utils/run-proxy'
import { getRequestMeta } from 'next/dist/server/request-meta'
import { BubbledError } from 'next/dist/server/lib/trace/tracer'

describe('running Proxy', () => {
  const url = '/before?item=one'

  it('leaves the response body and background work to their owners', async () => {
    const { req, res } = createRequestResponseMocks({ url })
    const response = new Response('body', { status: 201 })
    const result = await runProxy(req, res, parseUrl(url), true, async () => {
      expect(getRequestMeta(req, 'middlewareInvoke')).toBe(true)
      throw new BubbledError(true, {
        response,
        rewriteLocaleWasInferred: true,
        waitUntil: new Promise(() => {}),
      })
    })
    expect(result?.rewriteLocaleWasInferred).toBe(true)
    expect(res.statusCode).toBe(201)
    expect(result?.status).toBe(201)
    expect(result?.bodyStream).toBe(response.body)
    expect(await response.text()).toBe('body')
    expect(getRequestMeta(req, 'devRequestTimingMiddlewareEnd')).toBeDefined()
  })

  it('continues on the plain error thrown when the handler declines', async () => {
    const { req, res } = createRequestResponseMocks({ url })
    res.statusCode = 404
    const response = new Response(null, {
      headers: { 'x-middleware-next': '1' },
    })
    const result = await runProxy(req, res, parseUrl(url), false, async () => {
      throw Object.assign(new Error(), { result: { response } })
    })
    expect(res.statusCode).toBe(200)
    expect(result?.headers.get('x-middleware-next')).toBe('1')
    expect(result?.bodyStream).toBeDefined()
  })

  it('stops if the response closed while Proxy was running', async () => {
    const { req, res } = createRequestResponseMocks({ url })
    const result = await runProxy(req, res, parseUrl(url), false, async () => {
      res.destroy()
      expect(res.closed).toBe(true)
      expect(res.finished).toBe(false)
      throw new BubbledError(true, {
        response: new Response(null, { status: 202 }),
        waitUntil: Promise.resolve(),
      })
    })
    expect(res.statusCode).toBe(202)
    expect(result).toBeUndefined()
  })

  it('keeps an empty response distinct from a completed request', async () => {
    const { req, res } = createRequestResponseMocks({ url })
    const result = await runProxy(req, res, parseUrl(url), false, async () => {
      throw new BubbledError(true, {
        response: new Response(null, { status: 204 }),
        waitUntil: Promise.resolve(),
      })
    })
    expect(result?.status).toBe(204)
    expect(result?.bodyStream).toBeDefined()
  })

  it('finishes routing when the handler already wrote the response', async () => {
    const { req, res } = createRequestResponseMocks({ url })
    const result = await runProxy(req, res, parseUrl(url), false, async () => {
      res.end()
    })
    expect(result).toBeUndefined()
  })

  it('finishes on a client abort and propagates other errors', async () => {
    const { req, res } = createRequestResponseMocks({ url })
    const fail = (error: Error) =>
      runProxy(req, res, parseUrl(url), true, async () => {
        throw error
      })
    await expect(
      fail(new DOMException('closed', 'AbortError'))
    ).resolves.toBeUndefined()
    const failure = new Error('failed to run Proxy')
    await expect(fail(failure)).rejects.toBe(failure)
    expect(getRequestMeta(req, 'devRequestTimingMiddlewareEnd')).toBeDefined()
  })
})

describe('interpreting Proxy responses', () => {
  function outcome(
    headers: Record<string, string>,
    status = 200,
    current: Record<string, string> = {}
  ) {
    const result = {
      status,
      headers: new Headers(headers),
      bodyStream: new ReadableStream(),
      rewriteLocaleWasInferred: true,
    }
    const changes = getProxyOutcome(result, current)
    return { ...changes, result }
  }

  it('returns removals and replacements without changing either input', () => {
    const current = Object.freeze({
      old: 'drop',
      same: 'a',
      clear: 'b',
      again: 'c',
    })
    const { request, response, remove, action, result } = outcome(
      {
        'x-middleware-next': '1',
        'x-middleware-override-headers': 'same, clear, added, absent',
        'x-middleware-request-same': 'a',
        'x-middleware-request-added': 'd',
        'x-middleware-set-cookie': 'inner=1',
        'set-cookie': 'first=1, second=2',
        'content-length': '30',
        connection: 'keep-alive',
        again: 'from proxy',
      },
      200,
      current
    )
    expect(action).toEqual({ type: 'continue' })
    expect(remove).toEqual(new Set(['old', 'again']))
    expect(response).toEqual({
      again: 'from proxy',
      'set-cookie': ['first=1', 'second=2'],
    })
    expect({ ...request }).toStrictEqual({
      ...response,
      clear: undefined,
      added: 'd',
      'x-middleware-set-cookie': 'inner=1',
    })
    expect(result.headers.get('x-middleware-request-added')).toBe('d')
  })

  it('returns the length supplied by Proxy unchanged', () => {
    const { request } = outcome({
      'x-middleware-override-headers': 'content-length',
      'x-middleware-request-content-length': '10',
    })
    expect(request).toEqual({ 'content-length': '10' })
  })

  it('keeps the rewrite and inferred locale before a later action', () => {
    const destination = 'https://example.com/fr/next'
    const headers = { 'x-middleware-rewrite': destination }
    const { action, rewrite, response } = outcome(headers)
    expect(action).toEqual({ type: 'continue' })
    expect(rewrite).toEqual({ destination, localeWasInferred: true })
    expect(response).toEqual({})
    const redirect = outcome({ ...headers, location: '/end' }, 307)
    expect(redirect.rewrite).toEqual(rewrite)
    expect(redirect.action).toEqual({
      type: 'redirect',
      location: '/end',
      statusCode: 307,
    })
  })

  const responses: { status: number; headers: Record<string, string> }[] = [
    { status: 201, headers: { location: '/item' } },
    {
      status: 200,
      headers: { 'x-middleware-next': '1', 'x-middleware-refresh': '1' },
    },
    { status: 200, headers: {} },
  ]
  it.each(responses)(
    'passes the original stream through for $status with $headers',
    ({ status, headers }) => {
      const { action, result } = outcome(headers, status)
      expect(action.type).toBe('response')
      if (action.type !== 'response') throw new Error(action.type)
      expect(action.statusCode).toBe(status)
      expect(action.bodyStream).toBe(result.bodyStream)
    }
  )
})
