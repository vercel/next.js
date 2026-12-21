/* eslint-env jest */
/**
 * @jest-environment node
 */
import type { AddressInfo } from 'node:net'
import http from 'node:http'
import zlib from 'node:zlib'
import setupCompression from 'next/dist/compiled/compression'

import { NodeNextRequest, NodeNextResponse } from './base-http/node'
import { createRequestResponseMocks } from './lib/mock-request'
import { NextNodeServerSpan } from './lib/trace/constants'
import { getTracer } from './lib/trace/tracer'
import { sendResponse } from './send-response'
import { NextResponse } from './web/spec-extension/response'

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${port}`
}

describe('sendResponse', () => {
  let server: http.Server | undefined

  afterEach(async () => {
    if (server) {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server!.close(() => resolve()))
      server = undefined
    }
  })

  it('sends NextResponse.json via buffered fast path with content-length and no chunked encoding', async () => {
    const payload = { ok: true, count: 42 }
    let bodyGetterAccessed = false

    server = http.createServer(async (req, res) => {
      const response = NextResponse.json(payload, {
        status: 201,
        headers: { 'x-custom': 'value' },
      })
      const protoDesc = Object.getOwnPropertyDescriptor(
        Response.prototype,
        'body'
      )
      Object.defineProperty(response, 'body', {
        get() {
          bodyGetterAccessed = true
          return protoDesc?.get?.call(this) ?? null
        },
      })

      await sendResponse(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        response
      )
    })

    const url = await listen(server)
    const res = await fetch(url)
    const expectedText = JSON.stringify(payload)

    expect(res.status).toBe(201)
    expect(res.headers.get('content-type')).toBe('application/json')
    expect(res.headers.get('x-custom')).toBe('value')
    expect(res.headers.get('content-length')).toBe(
      String(Buffer.byteLength(expectedText))
    )
    expect(res.headers.get('transfer-encoding')).toBeNull()
    expect(await res.text()).toBe(expectedText)
    expect(bodyGetterAccessed).toBe(false)
  })

  it('handles HEAD requests on buffered NextResponse without sending a body', async () => {
    server = http.createServer(async (req, res) => {
      const response = NextResponse.json({ hello: 'world' })
      await sendResponse(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        response
      )
    })

    const url = await listen(server)
    const res = await fetch(url, { method: 'HEAD' })

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/json')
    expect(await res.text()).toBe('')
  })

  it('streams ReadableStream responses via streamToNodeResponse and respects waitUntil', async () => {
    let waitUntilResolved = false

    server = http.createServer(async (req, res) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('hello '))
          controller.enqueue(new TextEncoder().encode('world'))
          controller.close()
        },
      })
      const waitUntil = new Promise<void>((resolve) => {
        setTimeout(() => {
          waitUntilResolved = true
          resolve()
        }, 20)
      })

      await sendResponse(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        new Response(stream, {
          headers: {
            'content-type': 'text/plain',
            'x-middleware-set-cookie': 'internal=1',
            'set-cookie': 'a=1; Path=/, b=2; Path=/',
          },
        }),
        waitUntil
      )
    })

    const url = await listen(server)
    const res = await fetch(url)

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('hello world')
    expect(waitUntilResolved).toBe(true)
    expect(res.headers.get('x-middleware-set-cookie')).toBeNull()
    expect(res.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/'])
  })

  it('respects waitUntil on buffered NextResponse', async () => {
    let waitUntilResolved = false

    server = http.createServer(async (req, res) => {
      const waitUntil = new Promise<void>((resolve) => {
        setTimeout(() => {
          waitUntilResolved = true
          resolve()
        }, 20)
      })
      await sendResponse(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        NextResponse.json({ done: true }),
        waitUntil
      )
    })

    const url = await listen(server)
    const res = await fetch(url)

    expect(await res.json()).toEqual({ done: true })
    expect(waitUntilResolved).toBe(true)
  })

  it('falls back to streaming if response.body was accessed before sendResponse', async () => {
    server = http.createServer(async (req, res) => {
      const response = NextResponse.json({ streamed: true })
      // Accessing .body invalidates the buffered fast path.
      expect(response.body).toBeInstanceOf(ReadableStream)
      await sendResponse(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        response
      )
    })

    const url = await listen(server)
    const res = await fetch(url)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ streamed: true })
  })

  it('works with MockedResponse (whose req getter throws) for both streamed and buffered responses', async () => {
    // Streamed plain Response (e.g. image optimizer fetching local route handler)
    const mocked1 = createRequestResponseMocks({ url: '/image', method: 'GET' })
    await sendResponse(
      new NodeNextRequest(mocked1.req),
      new NodeNextResponse(mocked1.res),
      new Response('<svg></svg>', {
        status: 200,
        headers: { 'content-type': 'image/svg+xml' },
      })
    )
    expect(mocked1.res.statusCode).toBe(200)
    expect(mocked1.res.getHeader('content-type')).toBe('image/svg+xml')
    expect(Buffer.concat(mocked1.res.buffers).toString()).toBe('<svg></svg>')

    // Buffered NextResponse.json
    const mocked2 = createRequestResponseMocks({ url: '/json', method: 'GET' })
    await sendResponse(
      new NodeNextRequest(mocked2.req),
      new NodeNextResponse(mocked2.res),
      NextResponse.json({ ok: true })
    )
    expect(mocked2.res.statusCode).toBe(200)
    expect(Buffer.concat(mocked2.res.buffers).toString()).toBe('{"ok":true}')
  })

  it('leaves a committed response intact when waitUntil rejects so callers can end it cleanly', async () => {
    let rejectWaitUntil!: (err: Error) => void
    let serverError: unknown

    server = http.createServer(async (req, res) => {
      const waitUntil = new Promise<void>((_resolve, reject) => {
        rejectWaitUntil = reject
      })
      try {
        await sendResponse(
          new NodeNextRequest(req),
          new NodeNextResponse(res),
          new Response('committed'),
          waitUntil
        )
      } catch (err) {
        serverError = err
        if (res.headersSent && !res.writableEnded && !res.destroyed) {
          res.end()
        }
      }
    })

    const url = await listen(server)
    const res = await fetch(url)
    expect(res.status).toBe(200)

    rejectWaitUntil(new Error('revalidation failed'))
    await expect(res.text()).resolves.toBe('committed')
    expect(serverError).toBeInstanceOf(Error)
  })

  it('flushes compressed buffered body before waitUntil completes', async () => {
    const compress = setupCompression({ threshold: 0 })
    let resolveWaitUntil!: () => void
    const payload = JSON.stringify({ hello: 'compressed world' })

    server = http.createServer(async (req, res) => {
      // @ts-expect-error not express req/res
      compress(req, res, () => {})
      const waitUntil = new Promise<void>((resolve) => {
        resolveWaitUntil = resolve
      })
      await sendResponse(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        new NextResponse(payload, {
          headers: { 'content-type': 'application/json' },
        }),
        waitUntil
      )
    })

    const url = await listen(server)
    const receivedBeforeWaitUntil = await new Promise<string>(
      (resolve, reject) => {
        const req = http.get(
          url,
          { headers: { 'accept-encoding': 'gzip' } },
          (res) => {
            expect(res.headers['content-encoding']).toBe('gzip')
            const gunzip = zlib.createGunzip()
            let text = ''
            gunzip.on('data', (chunk: Buffer) => {
              text += chunk.toString()
              if (text === payload) {
                resolveWaitUntil()
              }
            })
            gunzip.on('end', () => resolve(text))
            gunzip.on('error', reject)
            res.pipe(gunzip)
          }
        )
        req.on('error', reject)
      }
    )

    expect(receivedBeforeWaitUntil).toBe(payload)
  })

  it('emits NextNodeServer.startResponse span for non-empty buffered responses', async () => {
    const traceSpy = jest.spyOn(getTracer(), 'trace')
    try {
      const mockedNonEmpty = createRequestResponseMocks({
        url: '/json',
        method: 'GET',
      })
      await sendResponse(
        new NodeNextRequest(mockedNonEmpty.req),
        new NodeNextResponse(mockedNonEmpty.res),
        NextResponse.json({ ok: true })
      )

      expect(traceSpy).toHaveBeenCalledWith(
        NextNodeServerSpan.startResponse,
        { spanName: 'start response' },
        expect.any(Function)
      )

      traceSpy.mockClear()

      const mockedEmpty = createRequestResponseMocks({
        url: '/empty',
        method: 'GET',
      })
      await sendResponse(
        new NodeNextRequest(mockedEmpty.req),
        new NodeNextResponse(mockedEmpty.res),
        new NextResponse('')
      )

      expect(traceSpy).not.toHaveBeenCalledWith(
        NextNodeServerSpan.startResponse,
        expect.anything(),
        expect.anything()
      )
    } finally {
      traceSpy.mockRestore()
    }
  })
})
