import { EventEmitter } from 'events'
import { createServer, IncomingMessage, request } from 'http'
import type { AddressInfo, Socket } from 'net'
import { Readable } from 'stream'
import { getCloneableBody } from 'next/dist/server/body-streams'
import { getRequestMeta } from 'next/dist/server/request-meta'

function mockIncoming(body: string): IncomingMessage {
  const readable = new Readable({ read() {} })
  process.nextTick(() => {
    readable.push(Buffer.from(body))
    readable.push(null)
  })
  return readable as unknown as IncomingMessage
}

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

async function readAllWeb(stream: Readable, timeoutMs = 1000): Promise<Buffer> {
  let timeout: ReturnType<typeof setTimeout>
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      reject(new Error('Timed out reading stream via Readable.toWeb()'))
    }, timeoutMs)
  })

  try {
    return await Promise.race([
      (async () => {
        const web = Readable.toWeb(stream)
        const reader = web.getReader()
        const out: Buffer[] = []

        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          out.push(Buffer.from(value))
        }

        return Buffer.concat(out)
      })(),
      timeoutPromise,
    ])
  } finally {
    clearTimeout(timeout!)
  }
}

describe('getCloneableBody', () => {
  it.each([
    { chunks: [], limit: 10, size: 0 },
    { chunks: ['hello'], limit: 10, size: 5 },
    { chunks: ['hello', 'world'], limit: 10, size: 10 },
    // The overflowing chunk is dropped whole, so the retained size is less
    // than the limit. It cannot be derived from the limit or Content-Length.
    { chunks: ['1234', '5678', '9012'], limit: 10, size: 8 },
    { chunks: ['too large'], limit: 3, size: 0 },
  ])(
    'records the exact replay size for $chunks',
    async ({ chunks, limit, size }) => {
      const req = new Readable({ read() {} }) as IncomingMessage
      const cloneable = getCloneableBody(req, limit)
      const warning = jest.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const copy = cloneable.cloneBodyStream()
        for (const chunk of chunks) req.push(Buffer.from(chunk))
        req.push(null)
        expect((await readAll(copy)).length).toBe(size)
        await cloneable.finalize()
        expect(getRequestMeta(req, 'replayBodySize')).toBe(size)
        expect((await readAll(req)).length).toBe(size)
      } finally {
        warning.mockRestore()
      }
    }
  )

  it('does not record a replay size without cloning the body', async () => {
    const req = mockIncoming('untouched')
    await getCloneableBody(req).finalize()
    expect(getRequestMeta(req, 'replayBodySize')).toBeUndefined()
    expect((await readAll(req)).toString()).toBe('untouched')
  })

  it('tracks the latest clone without double-counting or finalizing before it finishes', async () => {
    const req = mockIncoming('hello world')
    const cloneable = getCloneableBody(req)
    expect((await readAll(cloneable.cloneBodyStream())).toString()).toBe(
      'hello world'
    )
    await cloneable.finalize()

    // The original request has already ended, but the next clone still needs
    // to finish replaying before its size can be recorded.
    const copy = cloneable.cloneBodyStream()
    await cloneable.finalize()
    expect(getRequestMeta(req, 'replayBodySize')).toBe(11)
    expect((await readAll(copy)).toString()).toBe('hello world')

    // Routing may attach a new CloneableBody to the same request.
    const nextCloneable = getCloneableBody(req)
    await nextCloneable.finalize()
    expect(getRequestMeta(req, 'replayBodySize')).toBe(11)
    expect((await readAll(nextCloneable.cloneBodyStream())).toString()).toBe(
      'hello world'
    )
    await nextCloneable.finalize()
    expect(getRequestMeta(req, 'replayBodySize')).toBe(11)
    expect((await readAll(req)).toString()).toBe('hello world')
  })

  // Regression test for https://github.com/vercel/next.js/issues/95335
  //
  // After middleware clones the request body and `finalize()` swaps the buffered
  // stream back onto the request, the request must stay a plain Readable. The
  // buffered stream used to be a Duplex (PassThrough) whose writable-side
  // internals (`_writableState`, `write`, `end`, ...) were copied onto the
  // IncomingMessage, so a downstream handler reading a POST body via
  // `Readable.toWeb()` saw an unfinished writable side and hung forever.
  it('leaves the finalized request body consumable via Readable.toWeb()', async () => {
    const body = 'hello world'
    const req = mockIncoming(body)

    const cloneable = getCloneableBody(req)
    const middlewareCopy = cloneable.cloneBodyStream()

    // Middleware consumes its own copy of the body (e.g. via NextResponse.next()).
    expect((await readAll(middlewareCopy)).toString()).toBe(body)

    await cloneable.finalize()

    // The request must not masquerade as a writable stream after finalize.
    // TODO(as-any): pre-existing cast, not yet reviewed
    // eslint-disable-next-line @next/internal/no-as-any
    expect((req as any)._writableState).toBeUndefined()
    // TODO(as-any): pre-existing cast, not yet reviewed
    // eslint-disable-next-line @next/internal/no-as-any
    expect((req as any).write).toBeUndefined()
    // TODO(as-any): pre-existing cast, not yet reviewed
    // eslint-disable-next-line @next/internal/no-as-any
    expect((req as any).end).toBeUndefined()
    expect((await readAllWeb(req as unknown as Readable)).toString()).toBe(body)
  })

  it('preserves IncomingMessage._destroy and error listeners across finalize()', async () => {
    const body = 'hello world'
    const socket = Object.assign(new EventEmitter(), {
      destroyed: true,
      destroy() {},
    }) as unknown as Socket
    const req = new IncomingMessage(socket)

    let onceCalls = 0
    let onCalls = 0
    req.once('error', () => {
      onceCalls += 1
    })
    req.on('error', () => {
      onCalls += 1
    })

    const cloneable = getCloneableBody(req)
    const copy = cloneable.cloneBodyStream()
    req.push(Buffer.from(body))
    req.complete = true
    req.push(null)

    expect((await readAll(copy)).toString()).toBe(body)
    await cloneable.finalize()

    expect(Object.prototype.hasOwnProperty.call(req, '_destroy')).toBe(false)
    expect(req._destroy).toBe(IncomingMessage.prototype._destroy)

    req.emit('error', new Error('first'))
    req.emit('error', new Error('second'))
    expect(onceCalls).toBe(1)
    expect(onCalls).toBe(2)
    expect((await readAll(req)).toString()).toBe(body)
  })

  it.each([
    { removeListeners: false, label: 'with preserved error listeners' },
    { removeListeners: true, label: 'with all error listeners removed' },
  ])(
    'does not emit an uncaught error when a finalized IncomingMessage is destroyed ($label)',
    async ({ removeListeners }) => {
      const socket = Object.assign(new EventEmitter(), {
        destroyed: true,
        destroy() {},
      }) as unknown as Socket
      const req = new IncomingMessage(socket)

      const cloneable = getCloneableBody(req)
      const copy = cloneable.cloneBodyStream()
      req.push(Buffer.from('{}'))
      req.complete = true
      req.push(null)

      await readAll(copy)
      await cloneable.finalize()

      if (removeListeners) {
        req.removeAllListeners('error')
      }

      let uncaught: unknown = null
      const onUncaught = (err: unknown) => {
        uncaught = err
      }
      process.once('uncaughtException', onUncaught)
      try {
        const abortError = Object.assign(new Error('aborted'), {
          code: 'ECONNRESET',
        })
        req.destroy(abortError)
        await new Promise((resolve) => setTimeout(resolve, 20))
      } finally {
        process.removeListener('uncaughtException', onUncaught)
      }

      expect(uncaught).toBeNull()
    }
  )

  it('does not crash an http server when a client resets after finalize()', async () => {
    let finalized!: () => void
    const finalizedPromise = new Promise<void>((resolve) => {
      finalized = resolve
    })
    let resClosed!: () => void
    const resClosedPromise = new Promise<void>((resolve) => {
      resClosed = resolve
    })

    const server = createServer(async (req, res) => {
      const cloneable = getCloneableBody(req)
      const copy = cloneable.cloneBodyStream()
      await readAll(copy)
      await cloneable.finalize()

      if (req.url === '/reset') {
        res.once('close', resClosed)
        finalized()
        // Keep the response open until the client disconnects so Node tears
        // down the finalized IncomingMessage through the real socket path.
        await resClosedPromise
        if (!res.destroyed) {
          res.end()
        }
        return
      }

      const replayed = await readAll(req)
      res.end(replayed)
    })

    let uncaught: unknown = null
    const onUncaught = (err: unknown) => {
      uncaught = err
    }
    process.once('uncaughtException', onUncaught)

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve)
    })

    try {
      const { port } = server.address() as AddressInfo
      const resetReq = request({
        hostname: '127.0.0.1',
        port,
        path: '/reset',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': '11',
        },
      })
      resetReq.on('error', () => {})
      resetReq.end('{"ok":true}')

      await finalizedPromise
      resetReq.destroy()
      await resClosedPromise
      await new Promise((resolve) => setTimeout(resolve, 20))

      const nextBody = '{"after":"reset"}'
      const responseBody = await new Promise<string>((resolve, reject) => {
        const followUp = request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/ok',
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': String(Buffer.byteLength(nextBody)),
            },
          },
          async (res) => {
            try {
              resolve((await readAll(res)).toString())
            } catch (err) {
              reject(err)
            }
          }
        )
        followUp.on('error', reject)
        followUp.end(nextBody)
      })

      expect(uncaught).toBeNull()
      expect(responseBody).toBe(nextBody)
    } finally {
      process.removeListener('uncaughtException', onUncaught)
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    }
  })
})
