/* eslint-env jest */
/**
 * @jest-environment node
 */
import type { AddressInfo } from 'node:net'

import { AsyncLocalStorage } from 'node:async_hooks'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import zlib from 'node:zlib'
import { PassThrough, Readable } from 'node:stream'
import { promisify } from 'node:util'
import setupCompression from 'next/dist/compiled/compression'

import {
  pipeNodeReadableToNodeResponse,
  pipeToNodeResponse,
  streamToNodeResponse,
} from './pipe-readable'
import { ClientComponentLoadTracker } from './client-component-renderer-logger'

const gunzip = promisify(zlib.gunzip)

// Large enough that the socket keeps applying backpressure to a slow reader,
// so `res.write()` returns `false` many more times than Node's listener limit.
const CHUNK_SIZE = 64 * 1024
const CHUNK_COUNT = 48
const FILL = 'x'.charCodeAt(0)

/**
 * Counts how many `drain` listeners get added to each zlib stream the
 * `compression` middleware creates. Counting registrations rather than sampling
 * `listenerCount` keeps the assertion deterministic: the middleware forwards
 * `res.on` to the stream but not `removeListener`, so anything added is there
 * to stay.
 */
function trackGzipDrainRegistrations(): {
  streams: number
  drainRegistrations: number
  restore: () => void
} {
  const state = { streams: 0, drainRegistrations: 0, restore: () => {} }
  const originals: Array<[string, unknown]> = []

  for (const name of ['createGzip', 'createDeflate'] as const) {
    const original = zlib[name]
    originals.push([name, original])
    // zlib's exports are non-writable, so they have to be redefined.
    Object.defineProperty(zlib, name, {
      configurable: true,
      writable: true,
      value: (...args: Parameters<typeof original>) => {
        const stream = original(...args)
        state.streams++
        stream.on('newListener', (event) => {
          if (event === 'drain') state.drainRegistrations++
        })
        return stream
      },
    })
  }

  state.restore = () => {
    for (const [name, original] of originals) {
      Object.defineProperty(zlib, name, {
        configurable: true,
        writable: true,
        value: original,
      })
    }
  }

  return state
}

function createServer(
  pipe: (readable: Readable, res: http.ServerResponse) => Promise<void>
) {
  const compress = setupCompression()

  return http.createServer((req, res) => {
    // @ts-expect-error not express req/res
    compress(req, res, () => {})
    res.setHeader('content-type', 'text/html')

    let sent = 0
    const readable = Readable.from(
      (function* () {
        while (sent++ < CHUNK_COUNT) {
          yield Buffer.alloc(CHUNK_SIZE, FILL)
        }
      })()
    )

    void pipe(readable, res)
  })
}

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${port}`
}

/**
 * Reads the response a chunk at a time, pausing in between, so the server sees
 * sustained backpressure instead of draining immediately.
 */
async function readSlowly(url: string) {
  return new Promise<{ encoding?: string; body: Buffer }>((resolve, reject) => {
    const req = http.get(
      url,
      { headers: { 'accept-encoding': 'gzip' } },
      (res) => {
        const parts: Buffer[] = []
        res.on('data', (chunk: Buffer) => {
          parts.push(chunk)
          res.pause()
          setTimeout(() => res.resume(), 2)
        })
        res.on('end', () =>
          resolve({
            encoding: res.headers['content-encoding'],
            body: Buffer.concat(parts),
          })
        )
        res.on('error', reject)
      }
    )
    req.on('error', reject)
  })
}

describe.each([
  {
    name: 'pipeNodeReadableToNodeResponse',
    pipe: pipeNodeReadableToNodeResponse,
  },
  {
    name: 'pipeToNodeResponse',
    pipe: (readable: Readable, res: http.ServerResponse) =>
      pipeToNodeResponse(
        Readable.toWeb(readable) as ReadableStream<Uint8Array>,
        res
      ),
  },
  {
    name: 'streamToNodeResponse',
    pipe: (readable: Readable, res: http.ServerResponse) =>
      streamToNodeResponse(
        Readable.toWeb(readable) as ReadableStream<Uint8Array>,
        res
      ),
  },
])('$name', ({ pipe }) => {
  let tracker: ReturnType<typeof trackGzipDrainRegistrations>
  let server: http.Server | undefined
  let warnings: string[]
  let onWarning: (warning: Error) => void

  beforeEach(() => {
    tracker = trackGzipDrainRegistrations()
    warnings = []
    onWarning = (warning) => {
      if (warning.name === 'MaxListenersExceededWarning') {
        warnings.push(warning.message)
      }
    }
    process.on('warning', onWarning)
  })

  afterEach(async () => {
    process.off('warning', onWarning)
    tracker.restore()
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()))
      server = undefined
    }
  })

  it('reuses one gzip drain listener across many backpressured writes', async () => {
    server = createServer(pipe)
    const url = await listen(server)

    const { encoding, body } = await readSlowly(url)

    expect(encoding).toBe('gzip')
    expect(tracker.streams).toBe(1)

    // Without reuse this is one registration per backpressured write, which
    // Node reports as a probable leak once it passes `defaultMaxListeners`.
    expect(tracker.drainRegistrations).toBe(1)
    expect(tracker.drainRegistrations).toBeLessThan(
      EventEmitter.defaultMaxListeners
    )
    expect(warnings).toEqual([])

    // The reused listener must still resume the readable, or the response
    // stalls partway through.
    const decompressed = await gunzip(body)
    expect(decompressed).toHaveLength(CHUNK_SIZE * CHUNK_COUNT)
    expect(decompressed.every((byte) => byte === FILL)).toBe(true)
  })
})

it('cancels the producer and releases listeners when a response write fails', async () => {
  const failure = new Error('write failed')
  const cancel = jest.fn()
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('first'))
    },
    cancel,
  })
  const response = Object.assign(new EventEmitter(), {
    req: { method: 'GET' },
    statusCode: 200,
    flushHeaders: jest.fn(),
    write() {
      throw failure
    },
    destroy: jest.fn(),
  }) as unknown as http.ServerResponse

  await expect(streamToNodeResponse(readable, response)).rejects.toThrow(
    'failed to pipe response'
  )
  expect(response.destroy).toHaveBeenCalledWith(failure)
  expect(cancel).toHaveBeenCalledWith(failure)
  expect(readable.locked).toBe(false)
  expect(response.listenerCount('drain')).toBe(0)
  expect(response.listenerCount('close')).toBe(0)
})

describe('streamToNodeResponse lifecycle', () => {
  let server: http.Server

  function serve(
    readable: ReadableStream<Uint8Array>,
    statusCode = 200,
    waitUntilForEnd?: Promise<unknown>
  ) {
    return new Promise<unknown>((resolve) => {
      server = http.createServer((_req, res) => {
        res.statusCode = statusCode
        void streamToNodeResponse(readable, res, waitUntilForEnd).then(
          () => resolve(undefined),
          resolve
        )
      })
    })
  }

  afterEach(async () => {
    if (server) {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('ends empty responses and releases the reader', async () => {
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close()
      },
    })
    const completed = serve(readable)
    const response = await fetch(await listen(server))

    expect(await response.text()).toBe('')
    expect(await completed).toBeUndefined()
    expect(readable.locked).toBe(false)
  })

  it.each([
    { method: 'HEAD', statusCode: 200 },
    { method: 'GET', statusCode: 204 },
    { method: 'GET', statusCode: 304 },
  ])(
    'sends $method $statusCode headers before the producer closes',
    async ({ method, statusCode }) => {
      let closeProducer: () => void
      const readable = new ReadableStream<Uint8Array>({
        start(controller) {
          closeProducer = () => controller.close()
          controller.enqueue(new TextEncoder().encode('first'))
        },
      })
      const completed = serve(readable, statusCode)
      const url = await listen(server)
      const receivedStatus = await new Promise<number | undefined>(
        (resolve, reject) => {
          const request = http.request(
            url,
            { method, signal: AbortSignal.timeout(5000) },
            (response) => {
              // Completing the producer requires receiving headers first.
              closeProducer()
              response.resume()
              response.on('end', () => resolve(response.statusCode))
              response.on('error', reject)
            }
          )
          request.on('error', reject)
          request.end()
        }
      )

      expect(receivedStatus).toBe(statusCode)
      expect(await completed).toBeUndefined()
      expect(readable.locked).toBe(false)
    }
  )

  it('delivers chunks before the producer finishes', async () => {
    let controller: ReadableStreamDefaultController<Uint8Array>
    const readable = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value
        controller.enqueue(new TextEncoder().encode('first'))
      },
    })
    const completed = serve(readable)
    const url = await listen(server)
    const body = await new Promise<string>((resolve, reject) => {
      http
        .get(url, (res) => {
          let text = ''
          res.on('data', (chunk) => {
            text += chunk.toString()
            if (text === 'first') {
              controller.enqueue(new TextEncoder().encode('second'))
              controller.close()
            }
          })
          res.on('end', () => resolve(text))
          res.on('error', reject)
        })
        .on('error', reject)
    })

    expect(body).toBe('firstsecond')
    expect(await completed).toBeUndefined()
    expect(readable.locked).toBe(false)
  })

  it('cancels the producer when the client disconnects', async () => {
    let onCancel: (reason: unknown) => void
    const cancelled = new Promise<unknown>((resolve) => {
      onCancel = resolve
    })
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('first'))
      },
      cancel(reason) {
        onCancel(reason)
      },
    })
    const completed = serve(readable)
    const url = await listen(server)
    await new Promise<void>((resolve, reject) => {
      http
        .get(url, (res) => {
          res.once('data', () => {
            res.destroy()
            resolve()
          })
          res.on('error', () => {})
        })
        .on('error', reject)
    })

    expect(await cancelled).toMatchObject({ name: 'ResponseAborted' })
    expect(await completed).toBeUndefined()
    expect(readable.locked).toBe(false)
  })

  it.each([false, true])(
    'does not wait for background work on disconnect (producer closed: %s)',
    async (producerClosed) => {
      let resolveWaitUntil!: () => void
      const waitUntil = new Promise<void>((resolve) => {
        resolveWaitUntil = resolve
      })
      const readable = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('first'))
          if (producerClosed) controller.close()
        },
      })
      const completed = serve(readable, 200, waitUntil)
      const url = await listen(server)
      await new Promise<void>((resolve, reject) => {
        http
          .get(url, (res) => {
            res.once('data', () => {
              res.destroy()
              resolve()
            })
            res.on('error', () => {})
          })
          .on('error', reject)
      })

      // Must settle immediately without waiting for waitUntil to resolve.
      const outcome = await Promise.race([
        completed.then(() => 'settled'),
        new Promise<string>((resolve) =>
          setTimeout(() => resolve('hung'), 500)
        ),
      ])
      resolveWaitUntil()

      expect(outcome).toBe('settled')
      expect(readable.locked).toBe(false)
    }
  )

  it('ends a live response when background work reports an abort', async () => {
    const aborted = new Error('aborted')
    aborted.name = 'AbortError'
    const stream = new Response('complete').body!
    let rejectWork!: (error: Error) => void
    const work = new Promise<void>((_, reject) => {
      rejectWork = reject
    })
    const completed = serve(stream, 200, work)
    const response = await fetch(await listen(server))
    rejectWork(aborted)
    expect(await response.text()).toBe('complete')
    expect(await completed).toBeUndefined()
  })

  it('terminates a streamed response when the producer errors', async () => {
    const failure = new Error('producer failed')
    let fail!: () => void
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        fail = () => controller.error(failure)
        controller.enqueue(new TextEncoder().encode('first'))
      },
    })
    const completed = serve(readable)
    const url = await listen(server)
    const body = await new Promise<string>((resolve, reject) => {
      http
        .get(url, (res) => {
          let text = ''
          res.on('data', (chunk) => {
            text += chunk.toString()
            if (text === 'first') fail()
          })
          res.on('aborted', () => resolve(text))
          res.on('error', () => {})
        })
        .on('error', reject)
    })

    expect(body).toBe('first')
    expect(await completed).toMatchObject({
      message: 'failed to pipe response',
      cause: failure,
    })
    expect(readable.locked).toBe(false)
  })
})

describe('client component loading measurement at first write', () => {
  let server: http.Server | undefined
  let measure: jest.SpyInstance
  let pipe: typeof import('./pipe-readable')
  const previousPrefix = process.env.NEXT_OTEL_PERFORMANCE_PREFIX

  beforeAll(() => {
    process.env.NEXT_OTEL_PERFORMANCE_PREFIX = 'test'
    jest.isolateModules(() => {
      pipe = require('./pipe-readable') as typeof import('./pipe-readable')
    })
  })

  afterAll(() => {
    if (previousPrefix === undefined) {
      delete process.env.NEXT_OTEL_PERFORMANCE_PREFIX
    } else {
      process.env.NEXT_OTEL_PERFORMANCE_PREFIX = previousPrefix
    }
  })

  beforeEach(() => {
    measure = jest.spyOn(performance, 'measure').mockImplementation(() => {
      return {} as PerformanceMeasure
    })
  })

  afterEach(async () => {
    measure.mockRestore()
    if (server) {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server!.close(() => resolve()))
      server = undefined
    }
  })

  it.each(['web', 'node'] as const)(
    'measures the explicit %s tracker when the first chunk is written',
    async (streamKind) => {
      const tracker = new ClientComponentLoadTracker()
      tracker.beginRequire(100)
      tracker.finishRequire(100, 115)
      tracker.beginRequire(150)
      tracker.finishRequire(150, 160)
      tracker.beginChunk(200)
      const firstWrite = new Promise<void>((resolve) => {
        measure.mockImplementation(() => {
          resolve()
          return {} as PerformanceMeasure
        })
      })

      function loadAfterFirstWrite() {
        tracker.beginRequire(300)
        tracker.finishRequire(300, 330)
      }

      server = http.createServer((_req, res) => {
        if (streamKind === 'web') {
          const readable = new ReadableStream<Uint8Array>({
            start(controller) {
              setImmediate(() => {
                tracker.finishChunk(200, 250)
                controller.enqueue(new TextEncoder().encode('hello'))
                void firstWrite.then(() => {
                  loadAfterFirstWrite()
                  controller.enqueue(new TextEncoder().encode(' world'))
                  controller.close()
                })
              })
            },
          })
          void pipe
            .pipeToNodeResponse(readable, res, undefined, tracker)
            .catch((error) => res.destroy(error))
        } else {
          const readable = new PassThrough()
          void pipe
            .pipeNodeReadableToNodeResponse(readable, res, undefined, tracker)
            .catch((error) => res.destroy(error))
          setImmediate(() => {
            tracker.finishChunk(200, 250)
            readable.write('hello')
            void firstWrite.then(() => {
              loadAfterFirstWrite()
              readable.end(' world')
            })
          })
        }
      })

      const url = await listen(server)
      expect(await (await fetch(url)).text()).toBe('hello world')
      expect(measure).toHaveBeenCalledTimes(1)
      expect(measure).toHaveBeenCalledWith(
        'test:next-client-component-loading',
        { start: 100, end: 175 }
      )
    }
  )

  it('preserves producer AsyncLocalStorage context for startResponse when tracing is active', async () => {
    const als = new AsyncLocalStorage<string>()
    let observedStore: string | undefined

    const readable = als.run(
      'render-span-ctx',
      () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            setImmediate(() => {
              controller.enqueue(new TextEncoder().encode('chunk'))
              controller.close()
            })
          },
        })
    )

    const res = Object.assign(new EventEmitter(), {
      errored: null,
      destroyed: false,
      writableFinished: false,
      flushHeaders() {
        observedStore = als.getStore()
      },
      write: jest.fn(() => true),
      end() {
        ;(res as unknown as { writableFinished: boolean }).writableFinished =
          true
        res.emit('finish')
      },
      destroy: jest.fn(),
    }) as unknown as http.ServerResponse

    await als.run('outer-request-ctx', () =>
      pipe.pipeToNodeResponse(readable, res)
    )
    expect(observedStore).toBe('render-span-ctx')
  })

  it('settles cleanly when the response closes without emitting finish during end() with tracing active', async () => {
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('chunk'))
        controller.close()
      },
    })

    const res = Object.assign(new EventEmitter(), {
      errored: null,
      destroyed: false,
      writableFinished: false,
      flushHeaders: jest.fn(),
      write: jest.fn(() => true),
      end() {
        // Simulate a client disconnect during response finalization (e.g.
        // compressed flush) where `close` fires without `finish`.
        setImmediate(() => {
          ;(res as unknown as { destroyed: boolean }).destroyed = true
          res.emit('close')
        })
      },
      destroy: jest.fn(),
    }) as unknown as http.ServerResponse

    const outcome = await Promise.race([
      pipe.pipeToNodeResponse(readable, res).then(() => 'settled'),
      new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 1000)),
    ])

    expect(outcome).toBe('settled')
    expect(readable.locked).toBe(false)
    expect(res.listenerCount('drain')).toBe(0)
    expect(res.listenerCount('close')).toBe(0)
    expect(res.listenerCount('finish')).toBe(0)
  })
})

describe('pipeToNodeResponse lifecycle', () => {
  let server: http.Server | undefined

  afterEach(async () => {
    if (server) {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server!.close(() => resolve()))
      server = undefined
    }
  })

  it('returns early without locking readable or attaching listeners when response is already errored or destroyed', async () => {
    for (const flags of [
      { errored: new Error('already errored'), destroyed: false },
      { errored: null, destroyed: true },
    ]) {
      const readable = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('hello'))
          controller.close()
        },
      })
      const res = Object.assign(new EventEmitter(), {
        ...flags,
        writableFinished: false,
        flushHeaders: jest.fn(),
        write: jest.fn(),
        end: jest.fn(),
        destroy: jest.fn(),
      }) as unknown as http.ServerResponse

      await expect(pipeToNodeResponse(readable, res)).resolves.toBeUndefined()
      expect(readable.locked).toBe(false)
      expect(res.listenerCount('drain')).toBe(0)
      expect(res.listenerCount('close')).toBe(0)
      expect(res.listenerCount('finish')).toBe(0)
      await readable.cancel()
    }
  })

  it('handles synchronous drain emitted inside res.write() without deadlocking and cleans up all listeners', async () => {
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('a'))
        controller.enqueue(new TextEncoder().encode('b'))
        controller.close()
      },
    })
    const written: string[] = []
    const res = Object.assign(new EventEmitter(), {
      errored: null,
      destroyed: false,
      writableFinished: false,
      flushHeaders: jest.fn(),
      write(chunk: Uint8Array) {
        written.push(Buffer.from(chunk).toString('utf8'))
        // Emit drain synchronously before returning false.
        res.emit('drain')
        return false
      },
      end() {
        ;(res as unknown as { writableFinished: boolean }).writableFinished =
          true
        res.emit('finish')
      },
      destroy: jest.fn(),
    }) as unknown as http.ServerResponse

    await pipeToNodeResponse(readable, res)
    expect(written).toEqual(['a', 'b'])
    expect(readable.locked).toBe(false)
    expect(res.listenerCount('drain')).toBe(0)
    expect(res.listenerCount('close')).toBe(0)
    expect(res.listenerCount('finish')).toBe(0)
  })

  it('cancels upstream readable and cleans up listeners when both res.write() and res.end() throw synchronously', async () => {
    const writeError = new Error('write boom')
    const endError = new Error('end boom')
    const cancel = jest.fn()
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('chunk'))
      },
      cancel,
    })
    const res = Object.assign(new EventEmitter(), {
      errored: null,
      destroyed: false,
      writableFinished: false,
      flushHeaders: jest.fn(),
      write() {
        throw writeError
      },
      end() {
        throw endError
      },
      destroy: jest.fn(),
    }) as unknown as http.ServerResponse

    await expect(pipeToNodeResponse(readable, res)).rejects.toMatchObject({
      message: 'failed to pipe response',
      cause: endError,
    })
    expect(cancel).toHaveBeenCalledWith(endError)
    expect(readable.locked).toBe(false)
    expect(res.listenerCount('drain')).toBe(0)
    expect(res.listenerCount('close')).toBe(0)
    expect(res.listenerCount('finish')).toBe(0)
  })

  it('propagates non-abort source.cancel() rejection on premature close without unhandledRejection', async () => {
    const cancelFailure = new Error('cancel boom')
    const readable = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise(() => {})
      },
      cancel() {
        return Promise.reject(cancelFailure)
      },
    })
    const res = Object.assign(new EventEmitter(), {
      errored: null,
      destroyed: false,
      writableFinished: false,
      flushHeaders: jest.fn(),
      write: jest.fn(() => true),
      end: jest.fn(),
      destroy: jest.fn(() => {
        ;(res as unknown as { destroyed: boolean }).destroyed = true
      }),
    }) as unknown as http.ServerResponse

    const pipePromise = pipeToNodeResponse(readable, res)
    await new Promise((r) => setImmediate(r))
    res.emit('close')

    await expect(pipePromise).rejects.toMatchObject({
      message: 'failed to pipe response',
      cause: cancelFailure,
    })
    expect(readable.locked).toBe(false)
    expect(res.listenerCount('drain')).toBe(0)
    expect(res.listenerCount('close')).toBe(0)
    expect(res.listenerCount('finish')).toBe(0)
  })

  it('handles premature close during backpressure and cancels the producer on real TCP abort', async () => {
    let onCancel!: (reason: unknown) => void
    const cancelled = new Promise<unknown>((resolve) => {
      onCancel = resolve
    })
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('first'))
      },
      cancel(reason) {
        onCancel(reason)
      },
    })

    let pipeDone!: Promise<void>
    server = http.createServer((_req, res) => {
      pipeDone = pipeToNodeResponse(readable, res)
    })
    const url = await listen(server)

    await new Promise<void>((resolve, reject) => {
      http
        .get(url, (res) => {
          res.once('data', () => {
            res.destroy()
            resolve()
          })
          res.on('error', () => {})
        })
        .on('error', reject)
    })

    expect(await cancelled).toMatchObject({ name: 'ResponseAborted' })
    await expect(pipeDone).resolves.toBeUndefined()
    expect(readable.locked).toBe(false)
  })

  it('awaits waitUntilForEnd before res.end() and wakes cleanly on premature close during backpressure', async () => {
    let resolveWait!: () => void
    const waitUntil = new Promise<void>((resolve) => {
      resolveWait = resolve
    })
    const events: string[] = []
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('ok'))
        controller.close()
      },
    })
    const res = Object.assign(new EventEmitter(), {
      errored: null,
      destroyed: false,
      writableFinished: false,
      flushHeaders: jest.fn(),
      write() {
        events.push('write')
        return true
      },
      end() {
        events.push('end')
        ;(res as unknown as { writableFinished: boolean }).writableFinished =
          true
        res.emit('finish')
      },
      destroy: jest.fn(),
    }) as unknown as http.ServerResponse

    const promise = pipeToNodeResponse(readable, res, waitUntil)
    await new Promise((r) => setImmediate(r))
    expect(events).toEqual(['write'])
    resolveWait()
    await promise
    expect(events).toEqual(['write', 'end'])
    expect(res.listenerCount('drain')).toBe(0)
    expect(res.listenerCount('close')).toBe(0)
    expect(res.listenerCount('finish')).toBe(0)

    // Backpressure aborted by premature close before drain fires.
    const cancelBp = jest.fn()
    const bpStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('blocked'))
      },
      cancel: cancelBp,
    })
    const bpRes = Object.assign(new EventEmitter(), {
      errored: null,
      destroyed: false,
      writableFinished: false,
      flushHeaders: jest.fn(),
      write: jest.fn(() => false),
      end: jest.fn(),
      destroy: jest.fn(() => {
        ;(bpRes as unknown as { destroyed: boolean }).destroyed = true
      }),
    }) as unknown as http.ServerResponse

    const bpPromise = pipeToNodeResponse(bpStream, bpRes)
    await new Promise((r) => setImmediate(r))
    bpRes.emit('close')
    await expect(bpPromise).resolves.toBeUndefined()
    expect(cancelBp).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'ResponseAborted' })
    )
    expect(bpStream.locked).toBe(false)
    expect(bpRes.listenerCount('drain')).toBe(0)
    expect(bpRes.listenerCount('close')).toBe(0)
    expect(bpRes.listenerCount('finish')).toBe(0)
  })

  it.each([false, true])(
    'waits for finish on queued pipelined HTTP/1.1 streamed responses (buffered: %s)',
    async (buffered) => {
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
        const readable = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('streamed-second'))
            controller.close()
          },
        })
        await streamToNodeResponse(
          readable,
          res,
          undefined,
          buffered,
          'GET',
          false,
          true
        )
        secondSettledBeforeFirstEnded = !firstEnded
        secondWritableFinishedAtSettle = res.writableFinished
        secondDone()
      })

      await new Promise<void>((resolve) =>
        pipelinedServer.listen(0, '127.0.0.1', resolve)
      )
      const { port } =
        pipelinedServer.address() as import('node:net').AddressInfo

      try {
        const chunks: Buffer[] = []
        await new Promise<void>((resolve, reject) => {
          const client = net.connect(port, '127.0.0.1', () => {
            client.write(
              'GET /first HTTP/1.1\r\nHost: localhost\r\n\r\n' +
                'GET /second HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'
            )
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
        expect(wire).toContain('streamed-second')
      } finally {
        pipelinedServer.closeAllConnections()
        await new Promise<void>((resolve) =>
          pipelinedServer.close(() => resolve())
        )
      }
    }
  )
})
