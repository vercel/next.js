import type { ServerResponse } from 'node:http'
import type { Readable } from 'node:stream'
import { types } from 'node:util'

import {
  ResponseAborted,
  ResponseAbortedName,
  createAbortController,
} from './web/spec-extension/adapters/next-request'
import { createPromiseWithResolvers } from '../shared/lib/promise-with-resolvers'
import { getTracer } from './lib/trace/tracer'
import { NextNodeServerSpan } from './lib/trace/constants'
import type { ClientComponentLoadTracker } from './client-component-renderer-logger'

export function isAbortError(e: any): e is Error & { name: 'AbortError' } {
  return e?.name === 'AbortError' || e?.name === ResponseAbortedName
}

const HAS_CLIENT_COMPONENT_METRICS_ENABLED =
  'performance' in globalThis && process.env.NEXT_OTEL_PERFORMANCE_PREFIX

function createWriterFromResponse(
  res: ServerResponse,
  waitUntilForEnd?: Promise<unknown>,
  clientComponentLoadTracker?: ClientComponentLoadTracker
): WritableStream<Uint8Array> {
  let started = false

  // Create a promise that will resolve once the response has drained. See
  // https://nodejs.org/api/stream.html#stream_event_drain
  let drained = createPromiseWithResolvers<void>()
  function onDrain() {
    drained.resolve()
  }
  res.on('drain', onDrain)

  // If the finish event fires, it means we shouldn't block and wait for the
  // drain event.
  res.once('close', () => {
    res.off('drain', onDrain)
    drained.resolve()
  })

  // Create a promise that will resolve once the response has finished. See
  // https://nodejs.org/api/http.html#event-finish_1
  const finished = createPromiseWithResolvers<void>()
  res.once('finish', () => {
    finished.resolve()
  })

  // Create a writable stream that will write to the response.
  return new WritableStream<Uint8Array>({
    write: async (chunk) => {
      // You'd think we'd want to use `start` instead of placing this in `write`
      // but this ensures that we don't actually flush the headers until we've
      // started writing chunks.
      if (!started) {
        started = true

        if (HAS_CLIENT_COMPONENT_METRICS_ENABLED) {
          const metrics = clientComponentLoadTracker?.snapshot()
          if (metrics) {
            performance.measure(
              `${process.env.NEXT_OTEL_PERFORMANCE_PREFIX}:next-client-component-loading`,
              {
                start: metrics.clientComponentLoadStart,
                end:
                  metrics.clientComponentLoadStart +
                  metrics.clientComponentLoadTimes,
              }
            )
          }
        }

        res.flushHeaders()
        getTracer().trace(
          NextNodeServerSpan.startResponse,
          {
            spanName: 'start response',
          },
          () => undefined
        )
      }

      try {
        const ok = res.write(chunk)

        // Added by the `compression` middleware, this is a function that will
        // flush the partially-compressed response to the client.
        if ('flush' in res && typeof res.flush === 'function') {
          res.flush()
        }

        // If the write returns false, it means there's some backpressure, so
        // wait until it's streamed before continuing.
        if (!ok) {
          await drained.promise

          // Reset the drained promise so that we can wait for the next drain event.
          drained = createPromiseWithResolvers<void>()
        }
      } catch (err) {
        res.end()
        throw new Error('failed to write chunk to response', { cause: err })
      }
    },
    abort: (err) => {
      if (res.writableFinished) return

      res.destroy(err)
    },
    close: async () => {
      // if a waitUntil promise was passed, wait for it to resolve before
      // ending the response.
      if (waitUntilForEnd) {
        await waitUntilForEnd
      }

      if (res.writableFinished) return

      res.end()
      return finished.promise
    },
  })
}

export function streamToNodeResponse(
  readable: ReadableStream<Uint8Array>,
  res: ServerResponse,
  waitUntilForEnd?: Promise<unknown>,
  buffered = false,
  method?: string,
  detached = false,
  canCoalesceHeaders = false,
  requireUint8Array = false
): Promise<void> {
  const hasCompression = 'flush' in res && typeof res.flush === 'function'
  const statusCode = res.statusCode
  let reqMethod = method
  if (reqMethod === undefined) {
    try {
      reqMethod = res.req?.method
    } catch {}
  }
  const mustFlushHeadersFirst =
    !canCoalesceHeaders ||
    hasCompression ||
    statusCode === 204 ||
    statusCode === 304 ||
    reqMethod === 'HEAD'

  // Fast callback-driven pump for standard uncompressed streaming responses
  // without waitUntil or single-chunk lookahead: avoids per-chunk async/await
  // frames, upfront flushHeaders syscall (coalescing headers + first chunk),
  // and eager drain listener registration.
  if (
    !buffered &&
    !waitUntilForEnd &&
    !hasCompression &&
    !mustFlushHeadersFirst
  ) {
    if (res.errored || res.destroyed || res.writableFinished) {
      return Promise.resolve()
    }
    let reader: ReadableStreamDefaultReader<Uint8Array>
    try {
      reader = readable.getReader()
    } catch (err) {
      return Promise.reject(
        new Error('failed to pipe response', { cause: err })
      )
    }
    return new Promise<void>((resolve, reject) => {
      let closed = false
      let settled = false
      let started = false
      let drainAttached = false
      let waitingDrain = false

      const cleanup = () => {
        if (drainAttached) {
          drainAttached = false
          res.off('drain', onDrain)
        }
        res.off('close', onClose)
        reader.releaseLock()
      }

      const doneOk = () => {
        if (settled) return
        settled = true
        cleanup()
        resolve()
      }

      const fail = (err: unknown) => {
        if (settled) return
        settled = true
        if (drainAttached) {
          drainAttached = false
          res.off('drain', onDrain)
        }
        res.off('close', onClose)
        res.socket?.uncork()
        if (!res.writableFinished) {
          res.destroy(err as Error)
        }
        reader.cancel(err).catch(() => {})
        reader.releaseLock()
        if (isAbortError(err)) {
          resolve()
        } else {
          reject(new Error('failed to pipe response', { cause: err }))
        }
      }

      const onDrain = () => {
        if (!waitingDrain || closed || settled) return
        waitingDrain = false
        reader.read().then(onRead, fail)
      }

      const onClose = () => {
        closed = true
        waitingDrain = false
        if (!res.writableFinished) {
          reader.cancel(new ResponseAborted()).catch(() => {})
        }
        doneOk()
      }

      const onRead = (result: ReadableStreamReadResult<Uint8Array>) => {
        if (closed || settled) return
        if (result.done) {
          cleanup()
          if (res.writableFinished || res.destroyed) {
            settled = true
            resolve()
            return
          }
          if (detached) {
            settled = true
            res.end()
            resolve()
            return
          }
          const onEnd = () => {
            if (settled) return
            settled = true
            res.off('finish', onEnd)
            res.off('close', onEnd)
            resolve()
          }
          res.once('finish', onEnd)
          res.once('close', onEnd)
          res.end()
          if (res.writableFinished || res.destroyed) {
            onEnd()
          }
          return
        }

        if (!started) {
          started = true
          const tracer = getTracer()
          if (tracer.isTracingActive()) {
            tracer.trace(
              NextNodeServerSpan.startResponse,
              { spanName: 'start response' },
              () => undefined
            )
          }
        }

        if (requireUint8Array && !types.isUint8Array(result.value)) {
          fail(new TypeError('ReadableStream chunk is not a Uint8Array'))
          return
        }

        let ok: boolean
        try {
          ok = res.write(result.value)
        } catch (err) {
          fail(err)
          return
        }

        if (ok) {
          if (!closed && !settled) {
            reader.read().then(onRead, fail)
          }
        } else if (!closed) {
          waitingDrain = true
          if (!drainAttached) {
            drainAttached = true
            res.on('drain', onDrain)
          }
        }
      }

      res.once('close', onClose)
      reader.read().then(onRead, fail)
    })
  }

  return streamToNodeResponseFull(
    readable,
    res,
    waitUntilForEnd,
    buffered,
    hasCompression,
    mustFlushHeadersFirst,
    requireUint8Array
  )
}

async function streamToNodeResponseFull(
  readable: ReadableStream<Uint8Array>,
  res: ServerResponse,
  waitUntilForEnd: Promise<unknown> | undefined,
  buffered: boolean,
  hasCompression: boolean,
  mustFlushHeadersFirst: boolean,
  requireUint8Array: boolean
): Promise<void> {
  // Observe rejection immediately, even if the producer is still streaming or
  // the client disconnects. Report it only after writing the body.
  const pending = waitUntilForEnd?.then(
    () => undefined,
    (err) => new Error('failed to pipe response', { cause: err })
  )
  if (res.errored || res.destroyed || res.writableFinished) return

  let reader: ReadableStreamDefaultReader<Uint8Array>
  try {
    reader = readable.getReader()
  } catch (err) {
    // A locked stream failed before any bytes were committed. Let the route
    // send an error response rather than destroying the socket.
    throw new Error('failed to pipe response', { cause: err })
  }
  let resolveDrain: (() => void) | null = null
  let drainAttached = false
  let closed = false
  const onDrain = () => {
    resolveDrain?.()
    resolveDrain = null
  }
  const waitForDrain = () => {
    if (!drainAttached) {
      drainAttached = true
      res.on('drain', onDrain)
    }
    return new Promise<void>((resolve) => {
      resolveDrain = resolve
    })
  }

  const onClose = () => {
    closed = true
    onDrain()
    if (!res.writableFinished) {
      reader.cancel(new ResponseAborted()).catch(() => {})
    }
  }
  res.once('close', onClose)

  let finalChunk: Uint8Array | undefined
  try {
    let chunk = await reader.read()
    let next: ReadableStreamReadResult<Uint8Array> | undefined
    if (!chunk.done && !closed) {
      // Only look ahead on a known finite string/JSON stream. Never delay a
      // live stream's first byte or hold back the body while waiting for work.
      if (buffered && !pending) {
        next = await reader.read()
        if (closed) return
        if (next.done) {
          finalChunk = chunk.value
          chunk = next
        }
      }

      if (!chunk.done && mustFlushHeadersFirst) {
        // zlib may not emit bytes before a producer error destroys the socket,
        // and HEAD/204/304 responses ignore write(). Commit headers explicitly.
        res.flushHeaders()
      }
      getTracer().trace(
        NextNodeServerSpan.startResponse,
        { spanName: 'start response' },
        () => undefined
      )
    }

    while (!chunk.done && !closed) {
      if (requireUint8Array && !types.isUint8Array(chunk.value)) {
        throw new TypeError('ReadableStream chunk is not a Uint8Array')
      }
      const ok = res.write(chunk.value)
      if (hasCompression) {
        ;(res as ServerResponse & { flush: () => void }).flush()
      }
      if (!ok && !closed) {
        await waitForDrain()
      }
      chunk = next ?? (await reader.read())
      next = undefined
    }
  } catch (err) {
    // Let bytes that were already produced reach the client first.
    res.socket?.uncork()
    if (res.writableFinished) return
    res.destroy(err as Error)
    reader.cancel(err).catch(() => {})
    if (isAbortError(err)) return
    throw new Error('failed to pipe response', { cause: err })
  } finally {
    if (drainAttached) {
      res.off('drain', onDrain)
    }
    res.off('close', onClose)
    reader.releaseLock()
  }

  if (closed || res.writableFinished || res.destroyed) return

  // A disconnect after EOF must also release the sender. Leave committed
  // responses intact so the route can report a rejection and end them cleanly.
  if (pending) {
    const disconnected = createPromiseWithResolvers<void>()
    res.once('close', disconnected.resolve)
    try {
      const failure = await Promise.race([pending, disconnected.promise])
      if (res.writableFinished || res.destroyed || res.closed) return
      if (failure && !isAbortError(failure.cause)) throw failure
    } finally {
      res.off('close', disconnected.resolve)
    }
  }

  // The compression middleware commits headers before Node's end(chunk) can
  // compute the length. It removes this header if it actually compresses.
  if (
    buffered &&
    !pending &&
    !res.headersSent &&
    !res.hasHeader('content-length') &&
    !res.hasHeader('transfer-encoding') &&
    !res.hasHeader('trailer')
  ) {
    res.setHeader('Content-Length', finalChunk?.byteLength ?? 0)
  }

  const finished = new Promise<void>((resolve) => {
    const onDone = () => {
      res.off('finish', onDone)
      res.off('close', onDone)
      resolve()
    }
    res.once('finish', onDone)
    res.once('close', onDone)
  })
  // `compression` wraps res.end(), so don't pass a callback.
  res.end(finalChunk)
  await finished
}

export async function pipeToNodeResponse(
  readable: ReadableStream<Uint8Array>,
  res: ServerResponse,
  waitUntilForEnd?: Promise<unknown>,
  clientComponentLoadTracker?: ClientComponentLoadTracker
) {
  try {
    // If the response has already errored, then just return now.
    const { errored, destroyed } = res
    if (errored || destroyed) return

    // Create a new AbortController so that we can abort the readable if the
    // client disconnects.
    const controller = createAbortController(res)

    const writer = createWriterFromResponse(
      res,
      waitUntilForEnd,
      clientComponentLoadTracker
    )

    await readable.pipeTo(writer, { signal: controller.signal })
  } catch (err: any) {
    // If this isn't related to an abort error, re-throw it.
    if (isAbortError(err)) return

    throw new Error('failed to pipe response', { cause: err })
  }
}

export async function pipeNodeReadableToNodeResponse(
  readable: Readable,
  res: ServerResponse,
  waitUntilForEnd?: Promise<unknown>,
  clientComponentLoadTracker?: ClientComponentLoadTracker
) {
  try {
    // This module is also imported by the Edge response path. Keep the Node
    // dependency behind a compile-time guard so it is eliminated there.
    let onStreamFinished: typeof import('node:stream').finished
    if (process.env.NEXT_RUNTIME === 'edge') {
      throw new Error(
        'Invariant: cannot pipe a Node.js stream in the Edge runtime'
      )
    } else {
      onStreamFinished = (
        require('node:stream') as typeof import('node:stream')
      ).finished
    }

    const { errored, destroyed } = res
    if (errored || destroyed) {
      readable.destroy()
      return
    }

    let started = false

    const finished = createPromiseWithResolvers<void>()

    // One `drain` listener for the whole response, as in
    // `createWriterFromResponse` above. It must not be `res.once('drain')` per
    // backpressured write: the `compression` middleware forwards `res.on` to
    // its zlib stream but leaves `removeListener` pointing at the response, so
    // a `once` listener is never removed from the stream it was added to. Each
    // backpressured write would leak one, and past ten Node reports the stream
    // as a probable leak via `MaxListenersExceededWarning`.
    //
    // TODO: the upstream fix for that asymmetry is
    // https://github.com/expressjs/compression/pull/153, which intercepts
    // `removeListener` so it reaches the zlib stream. It has been open since
    // 2019 and is not in upstream 1.8.1; we vendor 1.7.4. If it ever lands and
    // we upgrade, `res.off('drain', onDrain)` below would start working with
    // compression active and the caveat on the `close` handler could go away.
    let paused = false
    const onDrain = () => {
      // The listener outlives the readable: `off` below cannot reach the zlib
      // stream either, so a late drain can arrive after teardown.
      if (!paused || readable.destroyed) return

      paused = false
      readable.resume()
    }
    res.on('drain', onDrain)

    res.once('close', () => {
      // Only removes the listener when compression is inactive, which is the
      // case where it was added to the response itself. Otherwise it lives on
      // the zlib stream, which is released with the response.
      res.off('drain', onDrain)
      readable.destroy()
      finished.resolve()
    })

    readable.on('data', (chunk: string | Uint8Array) => {
      // Object-mode readables carry strings and raw views. Custom servers
      // wrap `res.write` and may assume `Buffer.isBuffer(chunk)`.
      if (typeof chunk === 'string') {
        chunk = Buffer.from(chunk)
      } else if (!Buffer.isBuffer(chunk)) {
        chunk = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      }

      if (!started) {
        started = true

        if (
          'performance' in globalThis &&
          process.env.NEXT_OTEL_PERFORMANCE_PREFIX
        ) {
          const metrics = clientComponentLoadTracker?.snapshot()
          if (metrics) {
            performance.measure(
              `${process.env.NEXT_OTEL_PERFORMANCE_PREFIX}:next-client-component-loading`,
              {
                start: metrics.clientComponentLoadStart,
                end:
                  metrics.clientComponentLoadStart +
                  metrics.clientComponentLoadTimes,
              }
            )
          }
        }

        res.flushHeaders()
        getTracer().trace(
          NextNodeServerSpan.startResponse,
          {
            spanName: 'start response',
          },
          () => undefined
        )
      }

      const ok = res.write(chunk)

      if ('flush' in res && typeof res.flush === 'function') {
        res.flush()
      }

      if (!ok) {
        paused = true
        readable.pause()
      }
    })

    // finished() observes terminal state as well as future events. The render
    // pipeline can fail before this consumer attaches, and a premature close
    // does not emit 'end'. Waiting only for 'end'/'error' would hang in either
    // case. Only the readable side matters for a final Transform.
    onStreamFinished(
      readable,
      { readable: true, writable: false },
      async (err) => {
        if (err) {
          if (!isAbortError(err)) {
            res.destroy(err)
          }
          finished.resolve()
          return
        }

        if (waitUntilForEnd) {
          await waitUntilForEnd
        }

        if (!res.writableFinished) {
          res.end()
        }

        finished.resolve()
      }
    )

    await finished.promise
  } catch (err: any) {
    if (isAbortError(err)) return

    throw new Error('failed to pipe response', { cause: err })
  }
}
