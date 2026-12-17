import type { ServerResponse } from 'node:http'
import type { Readable } from 'node:stream'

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

export async function streamToNodeResponse(
  readable: ReadableStream<Uint8Array>,
  res: ServerResponse
): Promise<void> {
  if (res.errored || res.destroyed) return

  const reader = readable.getReader()
  let resolveDrain: (() => void) | null = null
  let closed = false
  const waitForDrain = () =>
    new Promise<void>((resolve) => {
      resolveDrain = resolve
    })

  const onDrain = () => {
    resolveDrain?.()
    resolveDrain = null
  }
  const onClose = () => {
    closed = true
    onDrain()
    if (!res.writableFinished) {
      reader.cancel(new ResponseAborted()).catch(() => {})
    }
  }
  res.on('drain', onDrain)
  res.once('close', onClose)

  try {
    let chunk = await reader.read()
    if (!chunk.done && !closed) {
      // Node ignores body writes for these responses, so flush headers explicitly.
      if (
        res.req.method === 'HEAD' ||
        res.statusCode < 200 ||
        res.statusCode === 204 ||
        res.statusCode === 304
      ) {
        res.flushHeaders()
      }
      getTracer().trace(
        NextNodeServerSpan.startResponse,
        { spanName: 'start response' },
        () => undefined
      )
    }

    while (!chunk.done && !closed) {
      const ok = res.write(chunk.value)
      // Flush partial compressed output.
      if ('flush' in res && typeof res.flush === 'function') {
        res.flush()
      }
      if (!ok && !closed) {
        await waitForDrain()
      }
      chunk = await reader.read()
    }

    if (closed || res.writableFinished) return

    const finished = new Promise<void>((resolve) => {
      res.once('finish', resolve)
      res.once('close', resolve)
    })
    // `compression` wraps res.end(), so don't pass a callback.
    res.end()
    await finished
  } catch (err) {
    // Let bytes that were already produced reach the client first.
    res.socket?.uncork()
    if (res.writableFinished) return
    res.destroy(err as Error)
    reader.cancel(err).catch(() => {})
    if (isAbortError(err)) return
    throw new Error('failed to pipe response', { cause: err })
  } finally {
    res.off('drain', onDrain)
    res.off('close', onClose)
    reader.releaseLock()
  }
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
