/* eslint-env jest */
/**
 * @jest-environment node
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import vm from 'node:vm'
import type { AddressInfo } from 'node:net'
import http from 'node:http'
import zlib from 'node:zlib'
import setupCompression from 'next/dist/compiled/compression'

import { NodeNextRequest, NodeNextResponse } from './base-http/node'
import { createRequestResponseMocks } from './lib/mock-request'
import { releaseCompressionStream } from './lib/release-compression-stream'
import { NextNodeServerSpan } from './lib/trace/constants'
import { getTracer } from './lib/trace/tracer'
import { sendResponse, sendResponseSyncOrAsync } from './send-response'
import {
  isUnmodifiedNativeServerResponseMethod,
  NATIVE_SERVER_RESPONSE_METHOD_TOKENS,
} from './native-server-response'
import { NextResponse } from './web/spec-extension/response'
import { NEXT_RESPONSE_FAST_SEND } from './web/utils'

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${port}`
}

function createCompressedServer(
  listener: http.RequestListener,
  threshold?: number
) {
  const compress = setupCompression({ threshold })
  return http.createServer((req, res) => {
    // @ts-expect-error not express req/res
    compress(req, res, () => {})
    res.once('close', () => {
      if (!res.writableFinished) releaseCompressionStream(res)
    })
    listener(req, res)
  })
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

  it('sets the byte length before compression commits uncompressed headers', async () => {
    const payload = { message: 'こんにちは' }
    server = createCompressedServer(async (req, res) => {
      res.setHeader('x-quota', 42)
      res.setHeader('x-tags', ['one', 'two'])
      const response = NextResponse.json(payload, {
        status: 201,
        headers: { 'x-custom': 'value' },
      })
      await sendResponse(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        response
      )
    })

    const res = await fetch(await listen(server), {
      headers: { 'accept-encoding': 'identity' },
    })
    const expectedText = JSON.stringify(payload)
    expect(res.status).toBe(201)
    expect(res.headers.get('content-type')).toBe('application/json')
    expect(res.headers.get('x-custom')).toBe('value')
    expect(res.headers.get('content-length')).toBe(
      String(Buffer.byteLength(expectedText))
    )
    expect(res.headers.get('transfer-encoding')).toBeNull()
    expect(await res.text()).toBe(expectedText)
  })

  it.each(['GET', 'HEAD'])(
    'settles clone cancellation and consumes the original on %s',
    async (method) => {
      const { req, res } = createRequestResponseMocks({ url: '/clone', method })
      const response = NextResponse.json({ ok: true })
      const clone = response.clone()
      const cancelled = clone.body!.cancel()
      await sendResponse(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        response
      )
      expect(response.bodyUsed).toBe(true)
      await cancelled
      expect(Buffer.concat(res.buffers).toString()).toBe(
        method === 'GET' ? '{"ok":true}' : ''
      )
      await expect(response.text()).rejects.toThrow()
    }
  )

  it('honors a replacement body without reading the getter twice', async () => {
    const { req, res } = createRequestResponseMocks({ url: '/', method: 'GET' })
    const response = new NextResponse('source')
    const get = jest.fn(() => new Response('replacement').body)
    Object.defineProperty(response, 'body', { get })
    await sendResponse(
      new NodeNextRequest(req),
      new NodeNextResponse(res),
      response
    )
    expect(get).toHaveBeenCalledTimes(1)
    expect(Buffer.concat(res.buffers).toString()).toBe('replacement')
  })

  it.each(['status text', 'Fetch header', 'Node header', 'Node header array'])(
    'keeps non-ASCII bytes consistent with streaming for %s',
    async (source) => {
      server = http.createServer(async (req, res) => {
        const disposition = 'attachment; filename="café.txt"'
        const init: ResponseInit = {}
        if (source === 'status text') init.statusText = 'Prêt'
        if (source === 'Fetch header')
          init.headers = { 'content-disposition': disposition }
        if (source === 'Node header')
          res.setHeader('Content-Disposition', disposition)
        if (source === 'Node header array')
          res.setHeader('X-Tags', ['one', 'café'])
        const response =
          req.url === '/stream'
            ? new Response('file', init)
            : new NextResponse('file', init)
        await sendResponse(
          new NodeNextRequest(req),
          new NodeNextResponse(res),
          response
        )
      })
      const url = await listen(server)
      const streamed = await fetch(`${url}/stream`)
      const buffered = await fetch(`${url}/buffered`)
      expect(buffered.statusText).toEqual(streamed.statusText)
      for (const name of ['content-disposition', 'x-tags']) {
        expect(buffered.headers.get(name)).toEqual(streamed.headers.get(name))
      }
      expect(await buffered.text()).toBe(await streamed.text())
    }
  )

  it.each([
    { method: 'HEAD', status: 200 },
    { method: 'GET', status: 204 },
    { method: 'GET', status: 304 },
    { method: 'GET', status: 200 },
  ])('handles Trailer for $method $status', async ({ method, status }) => {
    server = http.createServer(async (req, res) => {
      const response = new NextResponse(status === 200 ? 'body' : null, {
        status,
        headers: { trailer: 'X-Finished' },
      })
      await sendResponse(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        response
      )
    })
    const res = await fetch(await listen(server), { method })
    const hasBody = status === 200 && method === 'GET'
    expect(res.status).toBe(status)
    expect(res.headers.get('trailer')).toBe(hasBody ? 'X-Finished' : null)
    expect(await res.text()).toBe(hasBody ? 'body' : '')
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

  it('consumes a previously exposed body without replaying it', async () => {
    server = http.createServer(async (req, res) => {
      const response = NextResponse.json({ streamed: true })
      const reader = response.body!.getReader()
      await reader.read()
      reader.releaseLock()
      await sendResponse(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        response
      )
    })

    const url = await listen(server)
    const res = await fetch(url)

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('')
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

  it('commits headers before a compressed producer fails on the next pull', async () => {
    let first = true
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (first) {
          first = false
          controller.enqueue(new TextEncoder().encode('first'))
        } else {
          controller.error(new Error('producer failed'))
        }
      },
    })
    let failure: unknown
    server = createCompressedServer(async (req, res) => {
      try {
        await sendResponse(
          new NodeNextRequest(req),
          new NodeNextResponse(res),
          new Response(stream, {
            status: 202,
            headers: { 'content-type': 'text/plain' },
          })
        )
      } catch (error) {
        failure = error
      }
    })
    const url = await listen(server)
    const response = await new Promise<http.IncomingMessage>(
      (resolve, reject) => {
        http
          .get(url, { headers: { 'accept-encoding': 'gzip' } }, (res) => {
            res.on('error', () => {})
            res.on('close', () => resolve(res))
            res.resume()
          })
          .on('error', reject)
      }
    )
    expect(response.statusCode).toBe(202)
    expect(response.headers['content-encoding']).toBe('gzip')
    expect(response.complete).toBe(false)
    expect(failure).toMatchObject({ message: 'failed to pipe response' })
  })

  it('flushes compressed buffered body before waitUntil completes', async () => {
    let resolveWaitUntil!: () => void
    const payload = JSON.stringify({ hello: 'compressed world' })

    server = createCompressedServer(async (req, res) => {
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
    }, 0)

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

  it('frames null-body fast responses with Content-Length: 0 for 200/205 and no body framing for 204', async () => {
    server = http.createServer(async (req, res) => {
      const status = Number(req.url?.slice(1) || '200')
      const response = new Response(null, { status }) as Response & {
        [NEXT_RESPONSE_FAST_SEND]?: () => {
          status: number
          statusText: string
          rawBody: null
          defaultContentType: undefined
          headers: undefined
          headersInit: undefined
          markUsed: () => void
        }
      }
      response[NEXT_RESPONSE_FAST_SEND] = () => ({
        status,
        statusText: '',
        rawBody: null,
        defaultContentType: undefined,
        headers: undefined,
        headersInit: undefined,
        markUsed: () => {},
      })
      await sendResponseSyncOrAsync(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        response
      )
    })
    const baseUrl = await listen(server)

    const getRaw = (
      reqPath: string
    ): Promise<{ status: number; headers: http.IncomingHttpHeaders }> =>
      new Promise((resolve, reject) => {
        http
          .get(`${baseUrl}${reqPath}`, (res) => {
            res.resume()
            res.on('end', () =>
              resolve({ status: res.statusCode || 0, headers: res.headers })
            )
          })
          .on('error', reject)
      })

    const res200 = await getRaw('/200')
    expect(res200.status).toBe(200)
    expect(res200.headers['content-length']).toBe('0')
    expect(res200.headers['transfer-encoding']).toBeUndefined()

    const res205 = await getRaw('/205')
    expect(res205.status).toBe(205)
    expect(res205.headers['content-length']).toBe('0')
    expect(res205.headers['transfer-encoding']).toBeUndefined()

    const res204 = await getRaw('/204')
    expect(res204.status).toBe(204)
    expect(res204.headers['content-length']).toBeUndefined()
    expect(res204.headers['transfer-encoding']).toBeUndefined()
  })

  it('honors deleted default content-type and pre-existing transfer-encoding on fast responses', async () => {
    server = http.createServer(async (req, res) => {
      if (req.url === '/no-ct') {
        const response = NextResponse.json({ ok: true })
        response.headers.delete('content-type')
        await sendResponse(
          new NodeNextRequest(req),
          new NodeNextResponse(res),
          response
        )
        return
      }
      if (req.url === '/chunked') {
        res.setHeader('transfer-encoding', 'chunked')
        await sendResponse(
          new NodeNextRequest(req),
          new NodeNextResponse(res),
          NextResponse.json({ ok: true })
        )
        return
      }
      // Null-body fast response with rejecting waitUntil ends immediately without failing
      const rejectingWaitUntil = Promise.reject(new Error('bg failure'))
      rejectingWaitUntil.catch(() => {})
      const nullResp = new Response(null, { status: 204 }) as Response & {
        [NEXT_RESPONSE_FAST_SEND]?: () => {
          status: number
          statusText: string
          rawBody: null
          defaultContentType: undefined
          headers: undefined
          headersInit: undefined
          markUsed: () => void
        }
      }
      nullResp[NEXT_RESPONSE_FAST_SEND] = () => ({
        status: 204,
        statusText: '',
        rawBody: null,
        defaultContentType: undefined,
        headers: undefined,
        headersInit: undefined,
        markUsed: () => {},
      })
      await sendResponse(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        nullResp,
        rejectingWaitUntil
      )
    })
    const baseUrl = await listen(server)

    const noCtRes = await fetch(`${baseUrl}/no-ct`)
    expect(noCtRes.status).toBe(200)
    expect(noCtRes.headers.get('content-type')).toBeNull()
    expect(await noCtRes.text()).toBe('{"ok":true}')

    const chunkedRes = await fetch(`${baseUrl}/chunked`)
    expect(chunkedRes.status).toBe(200)
    expect(chunkedRes.headers.get('content-length')).toBeNull()
    expect(chunkedRes.headers.get('transfer-encoding')).toBe('chunked')
    expect(await chunkedRes.json()).toEqual({ ok: true })

    const nullRes = await fetch(`${baseUrl}/null`)
    expect(nullRes.status).toBe(204)
  })

  it('releases buffered waitUntil promptly when the client disconnects', async () => {
    let sendPromise!: Promise<void>
    let sendStarted!: () => void
    const started = new Promise<void>((r) => {
      sendStarted = r
    })
    const neverSettles = new Promise<void>(() => {})
    server = http.createServer((req, res) => {
      sendPromise = sendResponse(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        NextResponse.json({ ok: true }),
        neverSettles
      )
      sendStarted()
    })
    const baseUrl = await listen(server)
    const clientReq = http.get(baseUrl, (res) => {
      res.once('data', () => {
        clientReq.destroy()
      })
    })
    clientReq.on('error', () => {})
    await started
    await expect(sendPromise).resolves.toBeUndefined()
  })

  it('swallows AbortError waitUntil rejections and preserves non-ASCII header bytes with waitUntil', async () => {
    const abortErr = new Error('aborted')
    abortErr.name = 'AbortError'

    server = http.createServer(async (req, res) => {
      if (req.url === '/abort') {
        await sendResponse(
          new NodeNextRequest(req),
          new NodeNextResponse(res),
          NextResponse.json({ ok: true }),
          Promise.reject(abortErr)
        )
        return
      }
      const response = NextResponse.json(
        { ok: true },
        {
          headers: { 'content-disposition': 'attachment; filename="café.txt"' },
        }
      )
      await sendResponse(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        response,
        Promise.resolve()
      )
    })
    const baseUrl = await listen(server)

    const abortRes = await fetch(`${baseUrl}/abort`)
    expect(abortRes.status).toBe(200)
    expect(await abortRes.json()).toEqual({ ok: true })

    // Verify non-ASCII header bytes with waitUntil match flushHeaders UTF-8 encoding (C3 A9, not E9)
    const rawBytes = await new Promise<Buffer>((resolve, reject) => {
      const parsed = new URL(`${baseUrl}/non-ascii`)
      const net = require('node:net') as typeof import('node:net')
      const sock = net.connect(Number(parsed.port), parsed.hostname, () => {
        sock.write(
          `GET /non-ascii HTTP/1.1\r\nHost: ${parsed.host}\r\nConnection: close\r\n\r\n`
        )
      })
      const chunks: Buffer[] = []
      sock.on('data', (c) => chunks.push(c))
      sock.on('end', () => resolve(Buffer.concat(chunks)))
      sock.on('error', reject)
    })
    const headEnd = rawBytes.indexOf('\r\n\r\n')
    const headBuf = rawBytes.subarray(0, headEnd)
    expect(headBuf.includes(Buffer.from('café', 'utf8'))).toBe(true)
  })

  it('keeps fast-sent NextResponse.json bodies consumed across bodyUsed, body, clone, and text()', async () => {
    let sentResponse: NextResponse | undefined
    server = http.createServer(async (req, res) => {
      sentResponse = NextResponse.json({ consumed: true })
      await sendResponse(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        sentResponse
      )
    })
    const baseUrl = await listen(server)

    const res = await fetch(`${baseUrl}/`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ consumed: true })

    expect(sentResponse).toBeDefined()
    expect(sentResponse!.bodyUsed).toBe(true)
    await expect(sentResponse!.text()).rejects.toThrow(TypeError)
    expect(() => sentResponse!.clone()).toThrow(TypeError)
    // Accessing .body materializes the underlying native Response; it must stay consumed.
    expect(sentResponse!.body).not.toBeNull()
    expect(sentResponse!.bodyUsed).toBe(true)
    await expect(sentResponse!.text()).rejects.toThrow(TypeError)
    expect(() => sentResponse!.clone()).toThrow(TypeError)
  })

  it('observes waitUntil rejections before early returns on already-destroyed responses', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      let rejectWaitUntil!: (err: Error) => void
      const waitUntil = new Promise<void>((_, reject) => {
        rejectWaitUntil = reject
      })

      server = http.createServer(async (req, res) => {
        res.destroy()
        await sendResponse(
          new NodeNextRequest(req),
          new NodeNextResponse(res),
          NextResponse.json({ ok: true }),
          waitUntil
        )
      })
      const baseUrl = await listen(server)
      await fetch(`${baseUrl}/`).catch(() => {})

      rejectWaitUntil(new Error('late background failure'))
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('keeps null-body Response unconsumed and cloneable after fast sendResponse', async () => {
    let sentResponse: Response | undefined
    server = http.createServer(async (req, res) => {
      sentResponse = new Response(null, { status: 204 })
      await sendResponse(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        sentResponse
      )
    })
    const baseUrl = await listen(server)

    const res = await fetch(`${baseUrl}/`)
    expect(res.status).toBe(204)
    expect(sentResponse).toBeDefined()
    expect(sentResponse!.bodyUsed).toBe(false)
    expect(() => sentResponse!.clone()).not.toThrow()
    expect(await sentResponse!.text()).toBe('')
  })

  it('delivers iterable-provided headers on NextResponse via sendResponse', async () => {
    const makeIterableHeaders = () => ({
      *[Symbol.iterator]() {
        yield ['x-iterable', 'present'] as [string, string]
      },
    })

    server = http.createServer(async (req, res) => {
      const response =
        req.url === '/json'
          ? NextResponse.json(
              { ok: true },
              { headers: makeIterableHeaders() as unknown as HeadersInit }
            )
          : new NextResponse('hello', {
              headers: makeIterableHeaders() as unknown as HeadersInit,
            })
      await sendResponse(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        response
      )
    })
    const baseUrl = await listen(server)

    const jsonRes = await fetch(`${baseUrl}/json`)
    expect(jsonRes.headers.get('x-iterable')).toBe('present')
    expect(await jsonRes.json()).toEqual({ ok: true })

    const textRes = await fetch(`${baseUrl}/text`)
    expect(textRes.headers.get('x-iterable')).toBe('present')
    expect(await textRes.text()).toBe('hello')
  })

  it('keeps headersSent false before chunk 1 on fast streaming responses and frames empty streams with Content-Length: 0', async () => {
    let lockedHeadersSent: boolean | undefined
    let stringChunkRejected = false

    server = http.createServer(async (req, res) => {
      const nodeReq = new NodeNextRequest(req)
      const nodeRes = new NodeNextResponse(res)
      if (req.url === '/empty') {
        const emptyStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close()
          },
        })
        const fastRes = {
          [NEXT_RESPONSE_FAST_SEND]: () => ({
            status: 200,
            statusText: '',
            rawStream: emptyStream,
            defaultContentType: undefined,
            headers: undefined,
            headersInit: undefined,
            markUsed: () => {},
          }),
        } as unknown as Response
        await sendResponseSyncOrAsync(nodeReq, nodeRes, fastRes)
        return
      }
      if (req.url === '/locked') {
        const stream = new ReadableStream<Uint8Array>({ start() {} })
        stream.getReader()
        const fastRes = {
          [NEXT_RESPONSE_FAST_SEND]: () => ({
            status: 200,
            statusText: '',
            rawStream: stream,
            defaultContentType: undefined,
            headers: undefined,
            headersInit: undefined,
            markUsed: () => {},
          }),
        } as unknown as Response
        try {
          await sendResponseSyncOrAsync(nodeReq, nodeRes, fastRes)
        } catch {
          lockedHeadersSent = res.headersSent
          if (!res.headersSent) {
            res.statusCode = 500
            res.end('locked-500')
          }
        }
        return
      }
      if (req.url === '/string-chunk') {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue('not-uint8array')
            controller.close()
          },
        }) as unknown as ReadableStream<Uint8Array>
        const fastRes = {
          [NEXT_RESPONSE_FAST_SEND]: () => ({
            status: 200,
            statusText: '',
            rawStream: stream,
            defaultContentType: undefined,
            headers: undefined,
            headersInit: undefined,
            markUsed: () => {},
          }),
        } as unknown as Response
        try {
          await sendResponseSyncOrAsync(nodeReq, nodeRes, fastRes)
        } catch {
          stringChunkRejected = true
        }
        return
      }
    })

    const baseUrl = await listen(server)
    const emptyRes = await fetch(`${baseUrl}/empty`)
    expect(emptyRes.status).toBe(200)
    expect(emptyRes.headers.get('content-length')).toBe('0')
    expect(emptyRes.headers.get('transfer-encoding')).toBeNull()

    const lockedRes = await fetch(`${baseUrl}/locked`)
    expect(lockedHeadersSent).toBe(false)
    expect(lockedRes.status).toBe(500)
    expect(await lockedRes.text()).toBe('locked-500')

    await expect(fetch(`${baseUrl}/string-chunk`)).rejects.toThrow()
    expect(stringChunkRejected).toBe(true)
  })

  it('uses the single-writeHead buffered fast path even when preset ASCII headers like Vary are on res', async () => {
    let writeHeadArrayCalls = 0
    let usedSyncPath = false
    server = http.createServer(async (req, res) => {
      const origWriteHead = res.writeHead
      res.writeHead = function (this: http.ServerResponse, ...args: unknown[]) {
        if (Array.isArray(args[1]) || Array.isArray(args[2])) {
          writeHeadArrayCalls++
        }
        return (
          origWriteHead as (
            this: http.ServerResponse,
            ...a: unknown[]
          ) => http.ServerResponse
        ).apply(this, args)
      } as typeof res.writeHead

      if (req.url === '/vary-native-writehead') {
        // Restore native writeHead identity so the fast path engages
        res.writeHead = http.ServerResponse.prototype.writeHead
        res.setHeader('vary', ['rsc', 'next-router-state-tree'])
        res.setHeader('x-preset', 'keep-me')
        const response = NextResponse.json(
          { ok: true },
          {
            headers: {
              Vary: 'Origin',
              'x-preset': 'should-not-override',
              'x-added': 'yes',
            },
          }
        )
        const ret = sendResponseSyncOrAsync(
          new NodeNextRequest(req),
          new NodeNextResponse(res),
          response,
          undefined,
          true
        )
        usedSyncPath = ret === undefined
        if (ret) await ret
        return
      }

      if (req.url === '/non-ascii-preset') {
        res.writeHead = http.ServerResponse.prototype.writeHead
        res.setHeader('x-latin', 'caf\xe9')
        await sendResponse(
          new NodeNextRequest(req),
          new NodeNextResponse(res),
          NextResponse.json({ ok: true })
        )
        return
      }

      if (req.url === '/non-ascii-preset-stream') {
        res.writeHead = http.ServerResponse.prototype.writeHead
        res.setHeader('x-latin', 'caf\xe9')
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"ok":true}'))
            controller.close()
          },
        })
        await sendResponse(
          new NodeNextRequest(req),
          new NodeNextResponse(res),
          new Response(stream, {
            headers: { 'content-type': 'application/json' },
          })
        )
        return
      }

      // Wrapped writeHead must still work safely via the general path
      res.setHeader('vary', 'rsc')
      await sendResponse(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        NextResponse.json({ wrapped: true })
      )
    })

    const baseUrl = await listen(server)

    const fastRes = await fetch(`${baseUrl}/vary-native-writehead`)
    expect(usedSyncPath).toBe(true)
    expect(fastRes.status).toBe(200)
    expect(fastRes.headers.get('vary')).toBe(
      'rsc, next-router-state-tree, Origin'
    )
    expect(fastRes.headers.get('x-preset')).toBe('keep-me')
    expect(fastRes.headers.get('x-added')).toBe('yes')
    expect(fastRes.headers.get('content-length')).toBe('11')
    expect(await fastRes.json()).toEqual({ ok: true })

    const latinRes = await fetch(`${baseUrl}/non-ascii-preset`)
    const latinStreamRes = await fetch(`${baseUrl}/non-ascii-preset-stream`)
    expect(latinRes.status).toBe(200)
    expect(latinRes.headers.get('x-latin')).toBe(
      latinStreamRes.headers.get('x-latin')
    )
    expect(await latinRes.json()).toEqual({ ok: true })

    const wrappedRes = await fetch(`${baseUrl}/wrapped`)
    expect(writeHeadArrayCalls).toBe(0)
    expect(wrappedRes.headers.get('vary')).toBe('rsc')
    expect(await wrappedRes.json()).toEqual({ wrapped: true })
  })

  it('passes defaultVaryHeader directly to native writeHead without mutating res headers and merges user Vary safely', async () => {
    const defaultVary = 'rsc, next-router-state-tree'
    let nativeHadPresetHeaders: boolean | undefined
    let wrappedSawVaryInGetHeader: string | number | string[] | undefined

    server = http.createServer(async (req, res) => {
      const nodeReq = new NodeNextRequest(req)
      const nodeRes = new NodeNextResponse(res)

      if (req.url === '/fast-buffered') {
        nativeHadPresetHeaders = res.getHeaderNames().length > 0
        await sendResponseSyncOrAsync(
          nodeReq,
          nodeRes,
          NextResponse.json({ ok: true }, { headers: { Vary: 'Origin' } }),
          undefined,
          false,
          defaultVary
        )
        return
      }

      if (req.url === '/fast-dedup') {
        await sendResponseSyncOrAsync(
          nodeReq,
          nodeRes,
          NextResponse.json({ ok: true }, { headers: { vary: defaultVary } }),
          undefined,
          false,
          defaultVary
        )
        return
      }

      if (req.url === '/fast-stream') {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('streamed-vary'))
            controller.close()
          },
        })
        await sendResponseSyncOrAsync(
          nodeReq,
          nodeRes,
          new Response(stream, {
            headers: { 'content-type': 'text/plain', Vary: 'Accept-Language' },
          }),
          undefined,
          false,
          defaultVary
        )
        return
      }

      if (req.url === '/wrapped-writehead') {
        const origWriteHead = res.writeHead
        res.writeHead = function (
          this: http.ServerResponse,
          ...args: unknown[]
        ) {
          wrappedSawVaryInGetHeader = this.getHeader('vary')
          return (
            origWriteHead as (
              this: http.ServerResponse,
              ...a: unknown[]
            ) => http.ServerResponse
          ).apply(this, args)
        } as typeof res.writeHead
        await sendResponseSyncOrAsync(
          nodeReq,
          nodeRes,
          NextResponse.json({ wrapped: true }),
          undefined,
          false,
          defaultVary
        )
        return
      }

      if (req.url === '/head-method') {
        await sendResponseSyncOrAsync(
          nodeReq,
          nodeRes,
          NextResponse.json({ ok: true }),
          undefined,
          false,
          defaultVary
        )
        return
      }
    })

    const baseUrl = await listen(server)

    const fastBuf = await fetch(`${baseUrl}/fast-buffered`)
    expect(nativeHadPresetHeaders).toBe(false)
    expect(fastBuf.status).toBe(200)
    expect(fastBuf.headers.get('vary')).toBe(
      'rsc, next-router-state-tree, Origin'
    )
    expect(await fastBuf.json()).toEqual({ ok: true })

    const dedup = await fetch(`${baseUrl}/fast-dedup`)
    expect(dedup.headers.get('vary')).toBe(defaultVary)

    const fastStream = await fetch(`${baseUrl}/fast-stream`)
    expect(fastStream.status).toBe(200)
    expect(fastStream.headers.get('vary')).toBe(
      'rsc, next-router-state-tree, Accept-Language'
    )
    expect(await fastStream.text()).toBe('streamed-vary')

    const wrapped = await fetch(`${baseUrl}/wrapped-writehead`)
    expect(wrappedSawVaryInGetHeader).toBe(defaultVary)
    expect(wrapped.headers.get('vary')).toBe(defaultVary)

    const headRes = await fetch(`${baseUrl}/head-method`, { method: 'HEAD' })
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get('vary')).toBe(defaultVary)
    expect(await headRes.text()).toBe('')
  })

  it('detects prototype-level ServerResponse.prototype.writeHead wrappers and retains defaultVaryHeader on pre-commit Response getter throws', async () => {
    const defaultVary = 'rsc, next-router-state-tree'
    const origProtoWriteHead = http.ServerResponse.prototype.writeHead
    let protoWrapperSawVary: string | number | string[] | undefined

    server = http.createServer(async (req, res) => {
      const nodeReq = new NodeNextRequest(req)
      const nodeRes = new NodeNextResponse(res)

      if (req.url === '/proto-wrapped') {
        await sendResponseSyncOrAsync(
          nodeReq,
          nodeRes,
          NextResponse.json({ proto: true }),
          undefined,
          false,
          defaultVary
        )
        return
      }

      if (req.url === '/throwing-status') {
        const badResponse = Object.defineProperty(
          new Response('ok'),
          'status',
          {
            get() {
              throw new Error('status unavailable')
            },
          }
        )
        try {
          await sendResponseSyncOrAsync(
            nodeReq,
            nodeRes,
            badResponse,
            undefined,
            false,
            defaultVary
          )
        } catch {
          if (!res.headersSent) {
            await sendResponse(
              nodeReq,
              nodeRes,
              new Response(null, { status: 500 })
            )
          }
        }
        return
      }
    })

    const baseUrl = await listen(server)

    http.ServerResponse.prototype.writeHead = function (
      this: http.ServerResponse,
      ...args: unknown[]
    ) {
      protoWrapperSawVary = this.getHeader('vary')
      return (
        origProtoWriteHead as (
          this: http.ServerResponse,
          ...a: unknown[]
        ) => http.ServerResponse
      ).apply(this, args)
    } as typeof http.ServerResponse.prototype.writeHead

    try {
      const protoRes = await fetch(`${baseUrl}/proto-wrapped`)
      expect(protoRes.status).toBe(200)
      expect(protoWrapperSawVary).toBe(defaultVary)
      expect(protoRes.headers.get('vary')).toBe(defaultVary)
      expect(await protoRes.json()).toEqual({ proto: true })
    } finally {
      http.ServerResponse.prototype.writeHead = origProtoWriteHead
    }

    const errRes = await fetch(`${baseUrl}/throwing-status`)
    expect(errRes.status).toBe(500)
    expect(errRes.headers.get('vary')).toBe(defaultVary)
  })

  it('completes sendResponseSyncOrAsync synchronously when res.end finishes synchronously without detached mode', async () => {
    let writableFinished = false
    let headStatus = 0
    let endedBody: unknown
    const mockRes = {
      statusCode: 200,
      statusMessage: '',
      errored: null,
      destroyed: false,
      get writableFinished() {
        return writableFinished
      },
      getHeaderNames: () => [],
      hasHeader: () => false,
      getHeader: () => undefined,
      setHeader: () => {},
      writeHead(status: number) {
        headStatus = status
        return this
      },
      end(body?: unknown) {
        endedBody = body
        writableFinished = true
        return this
      },
      on: jest.fn(),
      once: jest.fn(),
      off: jest.fn(),
    } as unknown as http.ServerResponse

    const ret = sendResponseSyncOrAsync(
      new NodeNextRequest({
        method: 'GET',
        url: '/sync',
        headers: {},
      } as unknown as http.IncomingMessage),
      new NodeNextResponse(mockRes),
      NextResponse.json({ sync: true }),
      undefined,
      false
    )

    expect(ret).toBeUndefined()
    expect(headStatus).toBe(200)
    expect(endedBody).toBe('{"sync":true}')
    expect(mockRes.on).not.toHaveBeenCalled()
    expect(mockRes.once).not.toHaveBeenCalled()
  })

  it('retains eager header visibility when instrumentation is preloaded via --require before baseline initialization', async () => {
    const execFileAsync = promisify(execFile)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'next-preload-hdr-'))
    const baselinePath = require.resolve('./node-environment-baseline')
    const sendResponsePath = require.resolve('./send-response')
    const nodeHttpBasePath = require.resolve('./base-http/node')
    const nextResponsePath = require.resolve('./web/spec-extension/response')
    const tsxCjsPath = require.resolve('tsx/cjs')

    const runScenario = async (preloadCode: string | null) => {
      const args: string[] = []
      if (preloadCode !== null) {
        const preloadFile = path.join(
          tmpDir,
          `preload-${Math.random().toString(36).slice(2)}.cjs`
        )
        fs.writeFileSync(preloadFile, preloadCode)
        args.push('--require', preloadFile)
      }
      args.push(
        '--require',
        tsxCjsPath,
        '--eval',
        `
        const http = require('node:http')
        const { canDeferServerResponseHeaders } = require(${JSON.stringify(baselinePath)})
        const { sendResponseSyncOrAsync } = require(${JSON.stringify(sendResponsePath)})
        const { NodeNextRequest, NodeNextResponse } = require(${JSON.stringify(nodeHttpBasePath)})
        const { NextResponse } = require(${JSON.stringify(nextResponsePath)})

        const defaultVary = 'rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch'
        let canDefer = null
        let finishHeaders = null
        let headerNamesAfterSend = null

        const server = http.createServer(async (req, res) => {
          canDefer = canDeferServerResponseHeaders(res)
          if (globalThis.__attachFinishInServer) {
            res.on('finish', () => {
              finishHeaders = res.getHeaders()
            })
          }
          const nodeReq = new NodeNextRequest(req)
          const nodeRes = new NodeNextResponse(res)
          // Simulate NextNodeServer.invokeRouteModule eager vs deferred Vary decision
          let deferredVary
          if (canDefer) {
            deferredVary = defaultVary
          } else {
            res.appendHeader('vary', defaultVary)
          }
          await sendResponseSyncOrAsync(
            nodeReq,
            nodeRes,
            NextResponse.json({ ok: true }, { headers: { 'x-app': '1' } }),
            undefined,
            false,
            deferredVary
          )
          headerNamesAfterSend = res.getHeaderNames()
        })

        server.listen(0, '127.0.0.1', async () => {
          try {
            const { port } = server.address()
            const wireRes = await fetch('http://127.0.0.1:' + port + '/api/test')
            const wireBody = await wireRes.json()
            const wireHeaders = {
              vary: wireRes.headers.get('vary'),
              contentType: wireRes.headers.get('content-type'),
              xApp: wireRes.headers.get('x-app'),
            }
            console.log(JSON.stringify({
              canDefer,
              wrapperSawVary: globalThis.__wrapperSawVary ?? null,
              finishHeaders: globalThis.__finishHeaders ?? finishHeaders,
              dcHeaders: globalThis.__dcHeaders ?? null,
              headerNamesAfterSend,
              wireHeaders,
              wireBody,
            }))
          } finally {
            server.close()
          }
        })
        `
      )
      const { stdout } = await execFileAsync(process.execPath, args, {
        cwd: path.resolve(__dirname, '../..'),
        timeout: 15_000,
        killSignal: 'SIGKILL',
      })
      return JSON.parse(stdout.trim())
    }

    try {
      // 1. Preloaded --require patching ServerResponse.prototype.writeHead + finish listener
      const writeHeadPreload = await runScenario(`
        const http = require('node:http')
        const origWriteHead = http.ServerResponse.prototype.writeHead
        http.ServerResponse.prototype.writeHead = function (...args) {
          globalThis.__wrapperSawVary = this.getHeader('vary') ?? null
          this.on('finish', () => {
            globalThis.__finishHeaders = this.getHeaders()
          })
          return origWriteHead.apply(this, args)
        }
      `)
      expect(writeHeadPreload.canDefer).toBe(false)
      expect(writeHeadPreload.wrapperSawVary).toBe(
        'rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch'
      )
      expect(writeHeadPreload.finishHeaders).toMatchObject({
        vary: 'rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch',
        'content-type': 'application/json',
        'x-app': '1',
      })
      expect(writeHeadPreload.wireHeaders.vary).toBe(
        'rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch'
      )
      expect(writeHeadPreload.wireBody).toEqual({ ok: true })

      // 2. Preloaded --require attaching finish listener via http.Server.prototype.emit (without touching writeHead)
      const emitPreload = await runScenario(`
        const http = require('node:http')
        const origEmit = http.Server.prototype.emit
        http.Server.prototype.emit = function (event, req, res, ...rest) {
          if (event === 'request' && res) {
            res.on('finish', () => {
              globalThis.__finishHeaders = res.getHeaders()
            })
          }
          return origEmit.call(this, event, req, res, ...rest)
        }
      `)
      expect(emitPreload.canDefer).toBe(false)
      expect(emitPreload.finishHeaders).toMatchObject({
        vary: 'rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch',
        'content-type': 'application/json',
        'x-app': '1',
      })

      // 3. Preloaded --require subscribing to http.server.response.finish diagnostics_channel
      const dcFinishPreload = await runScenario(`
        const dc = require('node:diagnostics_channel')
        dc.subscribe('http.server.response.finish', ({ response }) => {
          globalThis.__dcHeaders = response.getHeaders()
        })
      `)
      expect(dcFinishPreload.canDefer).toBe(false)
      expect(dcFinishPreload.dcHeaders).toMatchObject({
        vary: 'rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch',
        'content-type': 'application/json',
        'x-app': '1',
      })

      // 4. Preloaded --require subscribing to http.server.response.created and inspecting headers on prefinish
      const dcCreatedPreload = await runScenario(`
        const dc = require('node:diagnostics_channel')
        dc.subscribe('http.server.response.created', ({ response }) => {
          response.on('prefinish', () => {
            globalThis.__dcHeaders = response.getHeaders()
          })
        })
      `)
      expect(dcCreatedPreload.canDefer).toBe(false)
      // On Node 22.12+ (where http.server.response.created fires), assert prefinish observed full headers.
      if (dcCreatedPreload.dcHeaders !== null) {
        expect(dcCreatedPreload.dcHeaders).toMatchObject({
          vary: 'rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch',
          'content-type': 'application/json',
          'x-app': '1',
        })
      }

      // 5. Control: uninstrumented process keeps fast deferred path enabled
      const uninstrumented = await runScenario(null)
      expect(uninstrumented.canDefer).toBe(true)
      expect(uninstrumented.headerNamesAfterSend).toEqual([])
      expect(uninstrumented.wireHeaders.vary).toBe(
        'rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch'
      )
      expect(uninstrumented.wireBody).toEqual({ ok: true })
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('populates response headers when late close or prefinish listeners are attached after initial eligibility check', async () => {
    const defaultVary = 'rsc, next-router-state-tree'
    let lateCloseHeaders: http.OutgoingHttpHeaders | undefined
    let latePrefinishHeaders: http.OutgoingHttpHeaders | undefined
    let internalOnlyHeaderNames: string[] | undefined

    server = http.createServer(async (req, res) => {
      const nodeReq = new NodeNextRequest(req)
      const nodeRes = new NodeNextResponse(res)

      if (req.url === '/internal-close-only') {
        // Simulates Next.js registering its own AfterContext onClose listener
        res.once('close', () => {})
        await sendResponseSyncOrAsync(
          nodeReq,
          nodeRes,
          NextResponse.json({ ok: true }, { headers: { 'x-tag': 'fast' } }),
          undefined,
          false,
          defaultVary,
          1
        )
        internalOnlyHeaderNames = res.getHeaderNames()
        return
      }

      if (req.url === '/late-close-listener') {
        // 1 internal Next.js close listener + 1 external late close listener
        res.once('close', () => {})
        res.on('close', () => {
          lateCloseHeaders = res.getHeaders()
        })
        await sendResponseSyncOrAsync(
          nodeReq,
          nodeRes,
          NextResponse.json(
            { ok: true },
            { headers: { 'x-tag': 'late-close' } }
          ),
          undefined,
          false,
          defaultVary,
          1
        )
        return
      }

      if (req.url === '/late-prefinish-listener') {
        res.once('close', () => {})
        res.on('prefinish', () => {
          latePrefinishHeaders = res.getHeaders()
        })
        await sendResponseSyncOrAsync(
          nodeReq,
          nodeRes,
          NextResponse.json(
            { ok: true },
            { headers: { 'x-tag': 'late-prefinish' } }
          ),
          undefined,
          false,
          defaultVary,
          1
        )
        return
      }
    })

    const baseUrl = await listen(server)

    const fastRes = await fetch(`${baseUrl}/internal-close-only`)
    expect(fastRes.status).toBe(200)
    expect(fastRes.headers.get('vary')).toBe(defaultVary)
    expect(internalOnlyHeaderNames).toEqual([])

    const lateCloseRes = await fetch(`${baseUrl}/late-close-listener`)
    expect(lateCloseRes.status).toBe(200)
    await lateCloseRes.json()
    // Wait a tick for close event after finish
    await new Promise((r) => setTimeout(r, 20))
    expect(lateCloseHeaders).toMatchObject({
      vary: defaultVary,
      'content-type': 'application/json',
      'x-tag': 'late-close',
    })

    const latePrefinishRes = await fetch(`${baseUrl}/late-prefinish-listener`)
    expect(latePrefinishRes.status).toBe(200)
    await latePrefinishRes.json()
    expect(latePrefinishHeaders).toMatchObject({
      vary: defaultVary,
      'content-type': 'application/json',
      'x-tag': 'late-prefinish',
    })
  })

  it('verifies native ServerResponse methods across Node 20–26 shapes and rejects wrappers', () => {
    // Node 20 style OutgoingMessage.prototype.end (uses this.socket, not this[kSocket])
    const node20End = vm.runInNewContext(
      "'use strict'; (function end(chunk, encoding, callback) { if (this.finished) { new ERR_STREAM_WRITE_AFTER_END(); } if (!this._header) { this._implicitHeader(); } return this; })"
    )
    // Node 22–26 style OutgoingMessage.prototype.end (uses this[kSocket])
    const node24End = vm.runInNewContext(
      "'use strict'; (function end(chunk, encoding, callback) { if (this.finished) { new ERR_STREAM_WRITE_AFTER_END(); } if (this[kSocket]) { this[kSocket].cork(); } if (!this._header) { this._implicitHeader(); } return this; })"
    )
    const userWrapper = function end(...args: unknown[]) {
      return args
    }
    const shimmerWrapped = Object.assign(
      vm.runInNewContext(
        "'use strict'; (function end(chunk, encoding, callback) { ERR_STREAM_WRITE_AFTER_END; this._implicitHeader(); })"
      ),
      { __wrapped: true }
    )
    const proxiedEnd = new Proxy(http.ServerResponse.prototype.end, {})
    const boundEnd = http.ServerResponse.prototype.end.bind(null)

    expect(
      isUnmodifiedNativeServerResponseMethod(
        node20End,
        'end',
        NATIVE_SERVER_RESPONSE_METHOD_TOKENS.end
      )
    ).toBe(true)
    expect(
      isUnmodifiedNativeServerResponseMethod(
        node24End,
        'end',
        NATIVE_SERVER_RESPONSE_METHOD_TOKENS.end
      )
    ).toBe(true)
    for (const method of [
      'writeHead',
      'end',
      'setHeader',
      'appendHeader',
    ] as const) {
      expect(
        isUnmodifiedNativeServerResponseMethod(
          http.ServerResponse.prototype[method],
          method,
          NATIVE_SERVER_RESPONSE_METHOD_TOKENS[method]
        )
      ).toBe(true)
    }
    expect(
      isUnmodifiedNativeServerResponseMethod(
        userWrapper,
        'end',
        NATIVE_SERVER_RESPONSE_METHOD_TOKENS.end
      )
    ).toBe(false)
    expect(
      isUnmodifiedNativeServerResponseMethod(
        shimmerWrapped,
        'end',
        NATIVE_SERVER_RESPONSE_METHOD_TOKENS.end
      )
    ).toBe(false)
    expect(
      isUnmodifiedNativeServerResponseMethod(
        proxiedEnd,
        'end',
        NATIVE_SERVER_RESPONSE_METHOD_TOKENS.end
      )
    ).toBe(false)
    expect(
      isUnmodifiedNativeServerResponseMethod(
        boundEnd,
        'end',
        NATIVE_SERVER_RESPONSE_METHOD_TOKENS.end
      )
    ).toBe(false)
  })

  it('skips deferred compression for small compressible buffered responses and installs it for large, streamed, HEAD, and custom-header responses', async () => {
    const nodeHttp = require('node:http') as typeof import('node:http')
    const nodeZlib = require('node:zlib') as typeof import('node:zlib')
    const createCompression =
      require('next/dist/compiled/compression') as typeof import('next/dist/compiled/compression')
    const compress = createCompression()
    const baseVary =
      'rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch'
    let compressionInstalledCount = 0
    const applyCompression = (
      req: import('node:http').IncomingMessage,
      res: import('node:http').ServerResponse
    ) => {
      compressionInstalledCount++
      // @ts-expect-error compression middleware uses express-style req/res
      compress(req, res, () => {})
    }

    const testServer = nodeHttp.createServer((req, res) => {
      const nodeReq = new NodeNextRequest(req)
      const nodeRes = new NodeNextResponse(res)
      let response: Response
      if (req.url === '/small') {
        response = NextResponse.json({ ok: true })
      } else if (req.url === '/large') {
        response = NextResponse.json({ data: 'a'.repeat(2048) })
      } else if (req.url === '/no-transform') {
        response = NextResponse.json(
          { ok: true },
          { headers: { 'cache-control': 'no-transform' } }
        )
      } else if (req.url === '/non-compressible') {
        response = new NextResponse('png-bytes', {
          headers: { 'content-type': 'image/png' },
        })
      } else if (req.url === '/stream') {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('s'.repeat(2048)))
            controller.close()
          },
        })
        response = new Response(stream, {
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        })
      } else {
        response = NextResponse.json({ ok: true })
      }
      const result = sendResponseSyncOrAsync(
        nodeReq,
        nodeRes,
        response,
        undefined,
        true,
        baseVary,
        0,
        applyCompression,
        true
      )
      if (result instanceof Promise) {
        result.catch((err) => {
          res.statusCode = 500
          res.end(String(err))
        })
      }
    })

    await new Promise<void>((resolve) =>
      testServer.listen(0, '127.0.0.1', resolve)
    )
    const { port } = testServer.address() as import('node:net').AddressInfo

    const rawRequest = (
      reqPath: string,
      method = 'GET',
      headers: Record<string, string> = { 'accept-encoding': 'gzip' }
    ) =>
      new Promise<{
        status: number | undefined
        headers: import('node:http').IncomingHttpHeaders
        body: Buffer
      }>((resolve, reject) => {
        const req = nodeHttp.request(
          { hostname: '127.0.0.1', port, path: reqPath, method, headers },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(c))
            res.on('end', () =>
              resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks),
              })
            )
            res.on('error', reject)
          }
        )
        req.on('error', reject)
        req.end()
      })

    try {
      // 1. Small (<1024 B) JSON skips compression middleware but preserves exact Vary: Accept-Encoding.
      compressionInstalledCount = 0
      const small = await rawRequest('/small')
      expect(compressionInstalledCount).toBe(0)
      expect(small.status).toBe(200)
      expect(small.headers['content-encoding']).toBeUndefined()
      expect(small.headers['content-type']).toBe('application/json')
      expect(small.headers.vary).toBe(`${baseVary}, Accept-Encoding`)
      expect(JSON.parse(small.body.toString('utf8'))).toEqual({ ok: true })

      // 2. Large (>=1024 B) JSON installs compression and gzips the payload.
      compressionInstalledCount = 0
      const large = await rawRequest('/large')
      expect(compressionInstalledCount).toBe(1)
      expect(large.status).toBe(200)
      expect(large.headers['content-encoding']).toBe('gzip')
      expect(large.headers.vary).toBe(`${baseVary}, Accept-Encoding`)
      expect(
        JSON.parse(nodeZlib.gunzipSync(large.body).toString('utf8'))
      ).toEqual({
        data: 'a'.repeat(2048),
      })

      // 3. Cache-Control: no-transform delegates to compression (no Accept-Encoding added to Vary).
      compressionInstalledCount = 0
      const noTransform = await rawRequest('/no-transform')
      expect(compressionInstalledCount).toBe(1)
      expect(noTransform.headers['content-encoding']).toBeUndefined()
      expect(noTransform.headers.vary).toBe(baseVary)

      // 4. Non-compressible custom content-type delegates to compression (no Accept-Encoding added).
      compressionInstalledCount = 0
      const nonComp = await rawRequest('/non-compressible')
      expect(compressionInstalledCount).toBe(1)
      expect(nonComp.headers['content-encoding']).toBeUndefined()
      expect(nonComp.headers['content-type']).toBe('image/png')
      expect(nonComp.headers.vary).toBe(baseVary)

      // 5. Streaming response installs compression and gzips.
      compressionInstalledCount = 0
      const streamed = await rawRequest('/stream')
      expect(compressionInstalledCount).toBe(1)
      expect(streamed.headers['content-encoding']).toBe('gzip')
      expect(nodeZlib.gunzipSync(streamed.body).toString('utf8')).toBe(
        's'.repeat(2048)
      )

      // 6. HEAD delegates to compression and sends no body.
      compressionInstalledCount = 0
      const head = await rawRequest('/small', 'HEAD')
      expect(compressionInstalledCount).toBe(1)
      expect(head.status).toBe(200)
      expect(head.body.length).toBe(0)
    } finally {
      testServer.closeAllConnections()
      await new Promise<void>((resolve) => testServer.close(() => resolve()))
    }
  })

  it('settles immediately on detached-socket ServerResponse for 204 fast buffered responses', async () => {
    const nodeHttp = require('node:http') as typeof import('node:http')
    const upgradeServer = nodeHttp.createServer()
    let outcome: string | undefined

    upgradeServer.on('upgrade', (req, socket) => {
      const netSocket = socket as import('node:net').Socket
      const res = new nodeHttp.ServerResponse(req)
      res.assignSocket(netSocket)
      res.detachSocket(netSocket)
      netSocket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'
      )

      const response = new Response(null, { status: 204 }) as Response & {
        [NEXT_RESPONSE_FAST_SEND]?: () => {
          status: number
          statusText: string
          rawBody: null
          defaultContentType: undefined
          headers: undefined
          headersInit: undefined
          markUsed: () => void
        }
      }
      response[NEXT_RESPONSE_FAST_SEND] = () => ({
        status: 204,
        statusText: '',
        rawBody: null,
        defaultContentType: undefined,
        headers: undefined,
        headersInit: undefined,
        markUsed: () => {},
      })
      const sent = sendResponseSyncOrAsync(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        response
      )
      outcome = sent === undefined ? 'sync' : 'async'
      Promise.resolve(sent).then(() => {
        netSocket.destroy()
      })
    })

    await new Promise<void>((resolve) =>
      upgradeServer.listen(0, '127.0.0.1', resolve)
    )
    const { port } = upgradeServer.address() as import('node:net').AddressInfo

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('204 detached-socket response hung')),
          2000
        )
        const req = nodeHttp.get({
          hostname: '127.0.0.1',
          port,
          path: '/ws',
          headers: { connection: 'Upgrade', upgrade: 'websocket' },
        })
        req.on('upgrade', (_res, sock) => {
          clearTimeout(timer)
          sock.destroy()
          resolve()
        })
        req.on('error', () => {
          clearTimeout(timer)
          resolve()
        })
      })
      expect(outcome).toBe('sync')
    } finally {
      upgradeServer.closeAllConnections()
      await new Promise<void>((resolve) => upgradeServer.close(() => resolve()))
    }
  })

  it('uses the single-writeHead buffered fast path for NextResponse.json with plain-object or Headers init', async () => {
    const nodeHttp = require('node:http') as typeof import('node:http')
    const seenHeaderCounts: Record<string, number> = {}
    const testServer = nodeHttp.createServer(async (req, res) => {
      const url = req.url || '/'
      const response =
        url === '/next-plain'
          ? NextResponse.json({ ok: true }, { headers: { 'x-a': '1' } })
          : NextResponse.json(
              { ok: true },
              { headers: new Headers({ 'x-a': '1' }) }
            )
      await sendResponseSyncOrAsync(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        response
      )
      seenHeaderCounts[url] = res.getHeaderNames().length
    })

    await new Promise<void>((resolve) =>
      testServer.listen(0, '127.0.0.1', resolve)
    )
    const { port } = testServer.address() as import('node:net').AddressInfo

    try {
      for (const routePath of ['/next-plain', '/next-headers']) {
        const res = await fetch(`http://127.0.0.1:${port}${routePath}`)
        expect(res.status).toBe(200)
        expect(res.headers.get('x-a')).toBe('1')
        expect(res.headers.get('content-type')).toBe('application/json')
        expect(await res.json()).toEqual({ ok: true })
        expect(seenHeaderCounts[routePath]).toBe(0)
      }
    } finally {
      testServer.closeAllConnections()
      await new Promise<void>((resolve) => testServer.close(() => resolve()))
    }
  })

  it('waits for finish on queued pipelined HTTP/1.1 buffered responses where res.socket is initially null', async () => {
    const net = require('node:net') as typeof import('node:net')
    let releaseFirst!: () => void
    const firstBlocking = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let firstEnded = false
    let secondSettledBeforeFirstEnded = false
    let secondWritableFinishedAtSettle = false
    let secondDone!: () => void
    const secondFinished = new Promise<void>((resolve) => {
      secondDone = resolve
    })

    const pipelinedServer = http.createServer(async (req, res) => {
      if (req.url === '/first') {
        await firstBlocking
        res.writeHead(200, { 'content-length': '5' })
        res.end('first')
        firstEnded = true
        return
      }
      expect(res.socket).toBeNull()
      await sendResponseSyncOrAsync(
        new NodeNextRequest(req),
        new NodeNextResponse(res),
        NextResponse.json({ second: true })
      )
      secondSettledBeforeFirstEnded = !firstEnded
      secondWritableFinishedAtSettle = res.writableFinished
      secondDone()
    })

    await new Promise<void>((resolve) =>
      pipelinedServer.listen(0, '127.0.0.1', resolve)
    )
    const { port } = pipelinedServer.address() as AddressInfo

    try {
      const chunks: Buffer[] = []
      await new Promise<void>((resolve, reject) => {
        const client = net.connect(port, '127.0.0.1', () => {
          client.write(
            'GET /first HTTP/1.1\r\nHost: localhost\r\n\r\n' +
              'GET /second HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'
          )
          // Release /first after /second has had time to run sendResponseSyncOrAsync.
          setTimeout(releaseFirst, 50)
        })
        client.on('data', (c: Buffer) => chunks.push(c))
        client.on('end', resolve)
        client.on('error', reject)
      })
      await secondFinished
      expect(secondSettledBeforeFirstEnded).toBe(false)
      expect(secondWritableFinishedAtSettle).toBe(true)
      const wire = Buffer.concat(chunks).toString('utf8')
      expect(wire).toContain('first')
      expect(wire).toContain('{"second":true}')
    } finally {
      pipelinedServer.closeAllConnections()
      await new Promise<void>((resolve) =>
        pipelinedServer.close(() => resolve())
      )
    }
  })
})
