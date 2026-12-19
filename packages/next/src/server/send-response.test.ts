/* eslint-env jest */
/**
 * @jest-environment node
 */
import type { AddressInfo } from 'node:net'
import http from 'node:http'

import { NodeNextRequest, NodeNextResponse } from './base-http/node'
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
})
