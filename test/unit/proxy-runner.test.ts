import { parseUrl } from 'next/dist/shared/lib/router/utils/parse-url'
import { createRequestResponseMocks } from 'next/dist/server/lib/mock-request'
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
