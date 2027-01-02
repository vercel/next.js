import type { ServerResponse } from 'node:http'
import type { Readable } from 'node:stream'
import { types } from 'node:util'

import {
  ResponseAborted,
  ResponseAbortedName,
  createAbortController,
} from './web/spec-extension/adapters/next-request'
import { createPromiseWithResolvers } from '../shared/lib/promise-with-resolvers'
import { getTracer, NOOP_TRACE_FN } from './lib/trace/tracer'
import { NextNodeServerSpan } from './lib/trace/constants'
import type { ClientComponentLoadTracker } from './client-component-renderer-logger'

export function isAbortError(e: any): e is Error & { name: 'AbortError' } {
  return e?.name === 'AbortError' || e?.name === ResponseAbortedName
}

/**
 * Returns true when `res` is a `ServerResponse` whose socket is `null` and is
 * not queued behind an earlier pipelined response on `res.req.socket` (for
 * example after `res.detachSocket(socket)` during a WebSocket upgrade or on an
 * unassigned `ServerResponse`). A pipelined HTTP/1.1 response keeps
 * `res.socket === null` while an earlier response still owns
 * `res.req.socket._httpMessage` and will emit `finish` once flushed.
 */
export function isDetachedSocketResponse(res: ServerResponse): boolean {
  if (res.socket !== null) {
    return false
  }
  try {
    const reqSocket = res.req?.socket as
      | (import('node:net').Socket & { _httpMessage?: unknown })
      | null
      | undefined
    if (reqSocket && reqSocket._httpMessage != null) {
      return false
    }
  } catch {
    // Ignore throwing `req` getters on custom mocks.
  }
  return true
}

const HAS_CLIENT_COMPONENT_METRICS_ENABLED =
  'performance' in globalThis && process.env.NEXT_OTEL_PERFORMANCE_PREFIX

function createWriterFromResponse(
  res: ServerResponse,
  waitUntilForEnd?: Promise<unknown>,
  clientComponentLoadTracker?: ClientComponentLoadTracker
): WritableStream<Uint8Array> {
  let started = false
  let closed = false

  // Create a promise that will resolve once the response has drained. See
  // https://nodejs.org/api/stream.html#stream_event_drain
  let drained = createPromiseWithResolvers<void>()
  function onDrain() {
    drained.resolve()
  }
  res.on('drain', onDrain)

  // Create a promise that will resolve once the response has finished or
  // closed prematurely. See https://nodejs.org/api/http.html#event-finish_1
  const finished = createPromiseWithResolvers<void>()
  function cleanupListeners() {
    res.off('drain', onDrain)
    res.off('close', onClose)
    res.off('finish', onFinish)
  }
  function onFinish() {
    cleanupListeners()
    finished.resolve()
  }
  function onClose() {
    closed = true
    cleanupListeners()
    drained.resolve()
    finished.resolve()
  }
  res.once('close', onClose)
  res.once('finish', onFinish)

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
      cleanupListeners()
      drained.resolve()
      finished.resolve()
      if (res.writableFinished) return

      res.destroy(err)
    },
    close: async () => {
      // if a waitUntil promise was passed, wait for it to resolve before
      // ending the response.
      if (waitUntilForEnd) {
        await waitUntilForEnd
      }

      if (closed || res.writableFinished || res.destroyed) {
        cleanupListeners()
        return
      }

      res.end()
      if (closed || res.writableFinished || res.destroyed) {
        cleanupListeners()
        return
      }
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
          if (
            res.writableFinished ||
            res.destroyed ||
            isDetachedSocketResponse(res)
          ) {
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
              NOOP_TRACE_FN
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
        NOOP_TRACE_FN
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

  let finishResolve: (() => void) | undefined
  const onDone = () => {
    res.off('finish', onDone)
    res.off('close', onDone)
    finishResolve?.()
  }
  const finished = new Promise<void>((resolve) => {
    finishResolve = resolve
  })
  res.once('finish', onDone)
  res.once('close', onDone)
  // `compression` wraps res.end(), so don't pass a callback.
  res.end(finalChunk)
  if (res.writableFinished || res.destroyed || isDetachedSocketResponse(res)) {
    onDone()
    return
  }
  await finished
}

export async function pipeToNodeResponse(
  readable: ReadableStream<Uint8Array>,
  res: ServerResponse,
  waitUntilForEnd?: Promise<unknown>,
  clientComponentLoadTracker?: ClientComponentLoadTracker
) {
  // When tracing is active, Node's `ReadableStream.pipeTo` invokes the
  // destination `write()` inside the producer's AsyncLocalStorage context so
  // `NextNodeServer.startResponse` stays parented under the active render span
  // (whereas `await reader.read()` resumes in the caller's context).
  if (getTracer().isTracingActive()) {
    try {
      const { errored, destroyed } = res
      if (errored || destroyed) return

      const controller = createAbortController(res)
      const writer = createWriterFromResponse(
        res,
        waitUntilForEnd,
        clientComponentLoadTracker
      )
      await readable.pipeTo(writer, { signal: controller.signal })
    } catch (err: unknown) {
      if (isAbortError(err)) return

      throw new Error('failed to pipe response', { cause: err })
    }
    return
  }

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  let aborted = false
  let drainResolve: (() => void) | null = null
  let drainedSync = false
  let finishResolve: (() => void) | null = null
  let cancelPromise: Promise<void> | null = null
  let hasCancelError = false
  let cancelError: unknown = null
  let listenersAttached = false

  function onDrain() {
    if (drainResolve) {
      const resolve = drainResolve
      drainResolve = null
      resolve()
    } else {
      drainedSync = true
    }
  }

  function waitForDrain(): Promise<void> {
    return new Promise<void>((resolve) => {
      drainResolve = resolve
    })
  }

  function onFinish() {
    if (finishResolve) {
      const resolve = finishResolve
      finishResolve = null
      resolve()
    }
  }

  function onClose() {
    res.off('drain', onDrain)
    if (drainResolve) {
      const resolve = drainResolve
      drainResolve = null
      resolve()
    }
    if (!res.writableFinished) {
      aborted = true
      if (finishResolve) {
        const resolve = finishResolve
        finishResolve = null
        resolve()
      }
      const abortErr = new ResponseAborted()
      if (reader && !cancelPromise) {
        cancelPromise = reader.cancel(abortErr).catch((err) => {
          hasCancelError = true
          cancelError = err
        })
      }
      if (!res.destroyed) {
        res.destroy(abortErr)
      }
    }
  }

  try {
    // If the response has already errored or been destroyed, return before
    // locking the readable stream or attaching listeners.
    const { errored, destroyed } = res
    if (errored || destroyed) return

    reader = readable.getReader()
    // Register one `drain` listener for the whole response so backpressured
    // writes under `compression` middleware never leak per-write listeners.
    res.on('drain', onDrain)
    res.once('close', onClose)
    listenersAttached = true

    let started = false
    for (;;) {
      let step: ReadableStreamReadResult<Uint8Array>
      try {
        step = await reader.read()
      } catch (err) {
        if (!aborted && !res.writableFinished) {
          res.destroy(err as Error)
        }
        throw err
      }

      if (aborted) {
        if (cancelPromise) await cancelPromise
        if (hasCancelError) throw cancelError
        return
      }

      if (step.done) break

      const chunk = step.value

      // Delay flushing headers until the first chunk is ready to write.
      if (!started) {
        started = true
        try {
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
        } catch (err) {
          await reader.cancel(err).catch(() => {})
          throw err
        }
      }

      let ok: boolean
      try {
        drainedSync = false
        ok = res.write(chunk)

        // Added by the `compression` middleware, this is a function that will
        // flush the partially-compressed response to the client.
        if ('flush' in res && typeof res.flush === 'function') {
          res.flush()
        }
      } catch (err) {
        res.off('close', onClose)
        let writeErr: unknown
        try {
          res.end()
          writeErr = new Error('failed to write chunk to response', {
            cause: err,
          })
        } catch (endErr) {
          writeErr = endErr
        }
        await reader.cancel(writeErr).catch(() => {})
        throw writeErr
      }

      // If write() signaled backpressure and didn't emit a synchronous drain
      // event inside write(), wait for drain (or premature close) before
      // pulling the next chunk.
      if (!ok && !drainedSync && !aborted) {
        await waitForDrain()
        if (aborted) {
          if (cancelPromise) await cancelPromise
          if (hasCancelError) throw cancelError
          return
        }
      }
    }

    // If a waitUntil promise was passed, wait for it to resolve before ending
    // the response.
    if (waitUntilForEnd) {
      await waitUntilForEnd
    }

    if (aborted) {
      if (cancelPromise) await cancelPromise
      if (hasCancelError) throw cancelError
      return
    }

    if (!res.writableFinished && !res.destroyed) {
      const finishPromise = new Promise<void>((resolve) => {
        finishResolve = resolve
      })
      res.once('finish', onFinish)
      res.end()
      if (!res.writableFinished && !res.destroyed && !aborted) {
        await finishPromise
      }
      if (aborted) {
        if (cancelPromise) await cancelPromise
        if (hasCancelError) throw cancelError
      }
    }
  } catch (err: unknown) {
    // If this isn't related to an abort error, re-throw it.
    if (isAbortError(err)) return

    throw new Error('failed to pipe response', { cause: err })
  } finally {
    if (listenersAttached) {
      res.off('drain', onDrain)
      res.off('close', onClose)
      res.off('finish', onFinish)
    }
    if (reader) {
      try {
        reader.releaseLock()
      } catch {}
    }
  }
}

export async function pipeNodeReadableToNodeResponse(
  readable: Readable,
  res: ServerResponse,
  waitUntilForEnd?: Promise<unknown>,
  clientComponentLoadTracker?: ClientComponentLoadTracker
) {
  try {
    const { errored, destroyed } = res
    if (errored || destroyed) return

    let started = false

    const finished = createPromiseWithResolvers<void>()

    // One `drain` listener for the whole response, as in
    // `pipeToNodeResponse` above. It must not be `res.once('drain')` per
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

    readable.on('end', async () => {
      if (waitUntilForEnd) {
        await waitUntilForEnd
      }

      if (!res.writableFinished) {
        res.end()
      }

      finished.resolve()
    })

    readable.on('error', (err) => {
      if (isAbortError(err)) {
        finished.resolve()
        return
      }

      res.destroy(err)
      finished.resolve()
    })

    await finished.promise
  } catch (err: any) {
    if (isAbortError(err)) return

    throw new Error('failed to pipe response', { cause: err })
  }
}
