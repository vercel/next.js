/**
 * Node.js stream operations for the rendering pipeline.
 * Loaded by stream-ops.ts when process.env.__NEXT_USE_NODE_STREAMS is true.
 *
 * AnyStream = AnyStreamType so the exported type surface matches stream-ops.web.ts,
 * allowing the switcher to assign either module without casts.
 * Rendering uses pipeable APIs; continue functions wrap the existing web
 * transforms via Readable.fromWeb() on their output.
 */

import type { PostponedState, PrerenderOptions } from 'react-dom/static'
import {
  renderToPipeableStream,
  resumeToPipeableStream,
} from 'react-dom/server'
import { prerender } from 'react-dom/static'
import { PassThrough, Readable, Transform } from 'node:stream'
import { isUtf8 } from 'node:buffer'

import {
  continueStaticPrerender as webContinueStaticPrerender,
  continueDynamicPrerender as webContinueDynamicPrerender,
  continueStaticFallbackPrerender as webContinueStaticFallbackPrerender,
  continueDynamicHTMLResume as webContinueDynamicHTMLResume,
  streamToBuffer as webStreamToBuffer,
  streamToString as webStreamToString,
  createDocumentClosingStream as webCreateDocumentClosingStream,
  createRuntimePrefetchTransformStream,
  CLOSE_TAG,
  nodeToWebByteStream,
} from '../stream-utils/node-web-streams-helper'
import { indexOfUint8Array } from '../stream-utils/uint8array-helpers'
import { ENCODED_TAGS } from '../stream-utils/encoded-tags'
import { createNodeBufferedTransformStream } from '../stream-utils/node-buffered-transform-stream'
import { MISSING_ROOT_TAGS_ERROR } from '../../shared/lib/errors/constants'
import {
  createFlightMarkup,
  createInlinedDataReadableStream,
  FLIGHT_DATA_ATTRIBUTE,
} from './use-flight-response'
import {
  htmlEscapeAttributeString,
  htmlEscapeJsonString,
} from '../../shared/lib/htmlescape'
import {
  ReplayableNodeStream,
  type AnyStream as AnyStreamType,
} from './app-render-prerender-utils'
import { createPromiseWithResolvers } from '../../shared/lib/promise-with-resolvers'
import { getTracer } from '../lib/trace/tracer'
import { AppRenderSpan } from '../lib/trace/constants'
import {
  atLeastOneTask,
  waitAtLeastOneReactRenderTask,
} from '../../lib/scheduler'
import { ResponseAborted } from '../web/spec-extension/adapters/next-request'
import type {
  FlightPayload,
  FlightClientModules,
  FlightRenderOptions,
} from './stream-ops.web'

// ---------------------------------------------------------------------------
// Re-export shared types from the web module
// ---------------------------------------------------------------------------

export type {
  ContinueStreamSharedOptions,
  ContinueFizzStreamOptions,
  ContinueStaticPrerenderOptions,
  ContinueDynamicHTMLResumeOptions,
  ServerPrerenderComponentMod,
  FlightPayload,
  FlightClientModules,
  FlightRenderOptions,
} from './stream-ops.web'

// ---------------------------------------------------------------------------
// AnyStream matches stream-ops.web.ts so both modules have the same type surface
// ---------------------------------------------------------------------------

export type AnyStream = AnyStreamType

export type FlightComponentMod = {
  renderToReadableStream: (
    model: any,
    webpackMap: any,
    options?: any
  ) => ReadableStream<Uint8Array>
  renderToPipeableStream?: (
    model: any,
    webpackMap: any,
    options?: any
  ) => {
    pipe<Writable extends NodeJS.WritableStream>(
      destination: Writable
    ): Writable
    abort(reason?: unknown): void
  }
}

export type FizzStreamResult = {
  stream: AnyStream
  allReady: Promise<void>
  abort?: (reason?: unknown) => void
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

type WebReadableStream = import('stream/web').ReadableStream

function nodeReadableToWebReadableStream(
  stream: Readable | ReadableStream<Uint8Array>
): ReadableStream<Uint8Array> {
  if (stream instanceof ReadableStream) {
    return stream
  }
  return nodeToWebByteStream(stream)
}

function webToReadable(
  stream: ReadableStream<Uint8Array> | Readable
): Readable {
  if (stream instanceof Readable) {
    return stream
  }
  return Readable.fromWeb(stream as WebReadableStream)
}

// ---------------------------------------------------------------------------
// Flight data injection – Node.js Transform that passes HTML chunks through
// while pulling from a separate data stream and interleaving its chunks.
// ---------------------------------------------------------------------------

function drainNodeReadable(
  src: Readable,
  dest: Transform,
  onChunk: (stream: Transform, chunk: string | Uint8Array) => void,
  onDone: () => void
): Promise<void> {
  return new Promise<void>((resolve) => {
    if (src.errored) {
      dest.destroy(src.errored)
      resolve()
      return
    }
    if (src.readableEnded) {
      onDone()
      resolve()
      return
    }
    if (src.destroyed) {
      const err: NodeJS.ErrnoException = new Error('Premature close')
      err.code = 'ERR_STREAM_PREMATURE_CLOSE'
      dest.destroy(err)
      resolve()
      return
    }

    let finished = false
    function cleanup() {
      src.off('data', onData)
      src.off('end', onEnd)
      src.off('error', onError)
      src.off('close', onClose)
      dest.off('close', onDestClose)
    }
    function onData(chunk: string | Uint8Array) {
      if (dest.destroyed) {
        cleanup()
        finished = true
        resolve()
        return
      }
      try {
        onChunk(dest, chunk)
      } catch (err) {
        cleanup()
        finished = true
        dest.destroy(err as Error)
        resolve()
      }
    }
    function onEnd() {
      cleanup()
      finished = true
      onDone()
      resolve()
    }
    function onError(err: Error) {
      cleanup()
      finished = true
      dest.destroy(err)
      resolve()
    }
    function onClose() {
      cleanup()
      if (!finished) {
        const err: NodeJS.ErrnoException = new Error('Premature close')
        err.code = 'ERR_STREAM_PREMATURE_CLOSE'
        dest.destroy(err)
      }
      resolve()
    }
    function onDestClose() {
      if (!finished) {
        cleanup()
        finished = true
        resolve()
      }
    }

    // Register terminal listeners before `data` so synchronous emitters
    // triggered by switching to flowing mode cannot miss `end`/`error`/`close`.
    src.once('end', onEnd)
    src.once('error', onError)
    src.once('close', onClose)
    dest.once('close', onDestClose)
    src.on('data', onData)
  })
}

function createFlightDataInjectionTransform(
  dataStream: Readable,
  delayDataUntilFirstHtmlChunk: boolean
): Transform {
  let htmlStreamFinished = false
  let pull: Promise<void> | null = null
  let donePulling = false

  function startOrContinuePulling(target: Transform) {
    if (!pull) {
      pull = startPulling(target)
    }
    return pull
  }

  function startPulling(target: Transform): Promise<void> {
    if (delayDataUntilFirstHtmlChunk && typeof dataStream.on === 'function') {
      // Buffer the inlined data stream until we've left the current Task so
      // it's inserted after flushing the shell.
      return atLeastOneTask().then(() => {
        if (target.destroyed) return
        return drainNodeReadable(
          dataStream,
          target,
          (stream, chunk) => {
            stream.push(chunk)
          },
          () => {
            donePulling = true
          }
        )
      })
    }

    return (async () => {
      if (delayDataUntilFirstHtmlChunk) {
        await atLeastOneTask()
      }
      if (target.destroyed) {
        return
      }

      try {
        const iterator = dataStream[Symbol.asyncIterator]()
        while (true) {
          const { done, value } = await iterator.next()
          if (done || target.destroyed) {
            donePulling = true
            return
          }

          // Prioritize HTML over RSC data: the SSR render produces HTML from
          // the same RSC stream, so yield a task to let HTML flush first.
          if (!delayDataUntilFirstHtmlChunk && !htmlStreamFinished) {
            await atLeastOneTask()
          }
          if (target.destroyed) {
            return
          }
          target.push(value)
        }
      } catch (err) {
        if (!target.destroyed) {
          target.destroy(err as Error)
        }
      }
    })()
  }

  const nodeTransform = new Transform({
    transform(chunk, _encoding, callback) {
      this.push(chunk)
      if (delayDataUntilFirstHtmlChunk) {
        startOrContinuePulling(this)
      }
      callback()
    },
    flush(callback) {
      htmlStreamFinished = true
      if (donePulling) {
        callback()
        return
      }
      startOrContinuePulling(this).then(
        () => callback(),
        (err) => callback(err as Error)
      )
    },
  })

  nodeTransform.once('close', () => {
    if (
      !nodeTransform.writableEnded &&
      !dataStream.destroyed &&
      !dataStream.readableEnded
    ) {
      dataStream.destroy()
    }
  })

  if (!delayDataUntilFirstHtmlChunk) {
    startOrContinuePulling(nodeTransform)
  }

  return nodeTransform
}

// ---------------------------------------------------------------------------
// Head insertion – Node.js Transform that inserts server-generated HTML
// (e.g. <script>, <style>) right before </head>, or prepends it if no
// </head> tag is found (PPR resume case).
// ---------------------------------------------------------------------------

function createHeadInsertionTransform(
  insert: () => Promise<string> | string
): Transform {
  let inserted = false
  let hasBytes = false

  function emitWithInsertion(
    stream: Transform,
    chunk: Uint8Array,
    insertion: string
  ) {
    if (inserted) {
      if (insertion) {
        stream.push(Buffer.from(insertion))
      }
      stream.push(chunk)
      return
    }

    const index = indexOfUint8Array(chunk, ENCODED_TAGS.CLOSED.HEAD)
    if (index !== -1) {
      if (insertion) {
        const encodedInsertion = Buffer.from(insertion)
        const merged = Buffer.allocUnsafe(
          chunk.length + encodedInsertion.length
        )
        merged.set(chunk.subarray(0, index))
        merged.set(encodedInsertion, index)
        merged.set(chunk.subarray(index), index + encodedInsertion.length)
        stream.push(merged)
      } else {
        stream.push(chunk)
      }
      inserted = true
    } else {
      if (insertion) {
        stream.push(Buffer.from(insertion))
      }
      stream.push(chunk)
      inserted = true
    }
  }

  return new Transform({
    transform(chunk: Uint8Array, _encoding, callback) {
      hasBytes = true

      try {
        const insertion = insert()
        if (typeof insertion === 'string') {
          emitWithInsertion(this, chunk, insertion)
          callback()
        } else {
          insertion.then(
            (resolved) => {
              try {
                emitWithInsertion(this, chunk, resolved)
                callback()
              } catch (err) {
                callback(err as Error)
              }
            },
            (err) => callback(err as Error)
          )
        }
      } catch (err) {
        callback(err as Error)
      }
    },
    flush(callback) {
      if (!hasBytes) {
        callback()
        return
      }
      try {
        const insertion = insert()
        if (typeof insertion === 'string') {
          if (insertion) {
            this.push(Buffer.from(insertion))
          }
          callback()
        } else {
          insertion.then(
            (resolved) => {
              try {
                if (resolved) {
                  this.push(Buffer.from(resolved))
                }
                callback()
              } catch (err) {
                callback(err as Error)
              }
            },
            (err) => callback(err as Error)
          )
        }
      } catch (err) {
        callback(err as Error)
      }
    },
  })
}

// ---------------------------------------------------------------------------
// Metadata transform – Node.js Transform that finds the «nxt-icon» meta mark
// and replaces it with a script tag (or removes it if inside <head>).
// ---------------------------------------------------------------------------

function spliceIconInsertion(
  chunk: Uint8Array,
  iconMarkIndex: number,
  iconMarkLength: number,
  insertion: string
): Buffer {
  const encodedInsertion = Buffer.from(insertion)
  const insertionLength = encodedInsertion.length
  const replaced = Buffer.allocUnsafe(
    chunk.length - iconMarkLength + insertionLength
  )
  replaced.set(chunk.subarray(0, iconMarkIndex))
  replaced.set(encodedInsertion, iconMarkIndex)
  replaced.set(
    chunk.subarray(iconMarkIndex + iconMarkLength),
    iconMarkIndex + insertionLength
  )
  return replaced
}

function createMetadataTransform(
  insert: () => Promise<string> | string
): Transform {
  let chunkIndex = -1
  let isMarkRemoved = false

  return new Transform({
    transform(chunk: Uint8Array, _encoding, callback) {
      chunkIndex++

      if (isMarkRemoved) {
        this.push(chunk)
        callback()
        return
      }

      const iconMarkIndex = indexOfUint8Array(
        chunk,
        ENCODED_TAGS.META.ICON_MARK
      )
      if (iconMarkIndex === -1) {
        this.push(chunk)
        callback()
        return
      }

      let iconMarkLength = ENCODED_TAGS.META.ICON_MARK.length
      if (chunk[iconMarkIndex + iconMarkLength] === 47) {
        iconMarkLength += 2
      } else {
        iconMarkLength++
      }

      if (
        chunkIndex === 0 &&
        iconMarkIndex < indexOfUint8Array(chunk, ENCODED_TAGS.CLOSED.HEAD)
      ) {
        const replaced = Buffer.allocUnsafe(chunk.length - iconMarkLength)
        replaced.set(chunk.subarray(0, iconMarkIndex))
        replaced.set(
          chunk.subarray(iconMarkIndex + iconMarkLength),
          iconMarkIndex
        )
        isMarkRemoved = true
        this.push(replaced)
        callback()
        return
      }

      isMarkRemoved = true
      try {
        const insertion = insert()
        if (typeof insertion === 'string') {
          this.push(
            spliceIconInsertion(chunk, iconMarkIndex, iconMarkLength, insertion)
          )
          callback()
        } else {
          insertion.then(
            (resolved) => {
              try {
                this.push(
                  spliceIconInsertion(
                    chunk,
                    iconMarkIndex,
                    iconMarkLength,
                    resolved
                  )
                )
                callback()
              } catch (err) {
                callback(err as Error)
              }
            },
            (err) => callback(err as Error)
          )
        }
      } catch (err) {
        callback(err as Error)
      }
    },
  })
}

// ---------------------------------------------------------------------------
// Deferred suffix – Node.js Transform that appends a suffix string after the
// first HTML chunk, deferring via queueMicrotask so the chunk flushes first.
// ---------------------------------------------------------------------------

function createDeferredSuffixTransform(suffix: string): Transform {
  let flushed = false
  const encodedSuffix = Buffer.from(suffix)

  return new Transform({
    transform(chunk, _encoding, callback) {
      this.push(chunk)

      if (!flushed) {
        flushed = true
        queueMicrotask(() => {
          this.push(encodedSuffix)
        })
      }
      callback()
    },
    flush(callback) {
      if (!flushed) {
        this.push(encodedSuffix)
      }
      callback()
    },
  })
}

// ---------------------------------------------------------------------------
// Move suffix – Node.js Transform that strips </body></html> from its
// original position and re-appends it at the very end of the stream, so any
// content injected after the suffix still appears before the closing tags.
// ---------------------------------------------------------------------------

function createMoveSuffixTransform(): Transform {
  let foundSuffix = false

  return new Transform({
    transform(chunk, _encoding, callback) {
      if (foundSuffix) {
        this.push(chunk)
        callback()
        return
      }

      const index = indexOfUint8Array(chunk, ENCODED_TAGS.CLOSED.BODY_AND_HTML)
      if (index > -1) {
        foundSuffix = true

        if (chunk.length === ENCODED_TAGS.CLOSED.BODY_AND_HTML.length) {
          callback()
          return
        }

        const before = chunk.subarray(0, index)
        this.push(before)

        if (chunk.length > ENCODED_TAGS.CLOSED.BODY_AND_HTML.length + index) {
          const after = chunk.subarray(
            index + ENCODED_TAGS.CLOSED.BODY_AND_HTML.length
          )
          this.push(after)
        }
      } else {
        this.push(chunk)
      }
      callback()
    },
    flush(callback) {
      this.push(ENCODED_TAGS.CLOSED.BODY_AND_HTML)
      callback()
    },
  })
}

// ---------------------------------------------------------------------------
// data-dpl-id insertion – Node.js Transform that inserts a `data-dpl-id`
// attribute on the opening <html tag for deployment identification.
// ---------------------------------------------------------------------------

function createHtmlDataDplIdTransform(dplId: string): Transform {
  let didTransform = false

  return new Transform({
    transform(chunk, _encoding, callback) {
      if (didTransform) {
        this.push(chunk)
        callback()
        return
      }

      const htmlTagIndex = indexOfUint8Array(chunk, ENCODED_TAGS.OPENING.HTML)
      if (htmlTagIndex === -1) {
        this.push(chunk)
        callback()
        return
      }

      const insertionPoint = htmlTagIndex + ENCODED_TAGS.OPENING.HTML.length
      const encodedAttribute = Buffer.from(` data-dpl-id="${dplId}"`)
      const modified = Buffer.allocUnsafe(
        chunk.length + encodedAttribute.length
      )

      modified.set(chunk.subarray(0, insertionPoint))
      modified.set(encodedAttribute, insertionPoint)
      modified.set(
        chunk.subarray(insertionPoint),
        insertionPoint + encodedAttribute.length
      )

      this.push(modified)
      didTransform = true
      callback()
    },
  })
}

// ---------------------------------------------------------------------------
// Root layout validator – Node.js Transform that checks whether <html> and
// <body> tags are present in the streamed output.  Dev-only; appends an
// error template when tags are missing so the error overlay can display it.
// ---------------------------------------------------------------------------

function createRootLayoutValidatorTransform(): Transform {
  let foundHtml = false
  let foundBody = false

  return new Transform({
    transform(chunk, _encoding, callback) {
      if (
        !foundHtml &&
        indexOfUint8Array(chunk, ENCODED_TAGS.OPENING.HTML) > -1
      ) {
        foundHtml = true
      }
      if (
        !foundBody &&
        indexOfUint8Array(chunk, ENCODED_TAGS.OPENING.BODY) > -1
      ) {
        foundBody = true
      }
      this.push(chunk)
      callback()
    },
    flush(callback) {
      const missingTags: ('html' | 'body')[] = []
      if (!foundHtml) missingTags.push('html')
      if (!foundBody) missingTags.push('body')

      if (missingTags.length) {
        this.push(
          Buffer.from(
            `<html id="__next_error__">
            <template
              data-next-error-message="Missing ${missingTags
                .map((c) => `<${c}>`)
                .join(
                  missingTags.length > 1 ? ' and ' : ''
                )} tags in the root layout.\nRead more at https://nextjs.org/docs/messages/missing-root-layout-tags"
              data-next-error-digest="${MISSING_ROOT_TAGS_ERROR}"
              data-next-error-stack=""
            ></template>
          `
          )
        )
      }
      callback()
    },
  })
}

// ---------------------------------------------------------------------------
// Rendering functions (output Node Readable natively via PassThrough)
// ---------------------------------------------------------------------------

export { renderToWebFlightStream } from './stream-ops.web'

export function renderToNodeFlightStream(
  ComponentMod: FlightComponentMod,
  payload: FlightPayload,
  clientModules: FlightClientModules,
  opts: FlightRenderOptions
): AnyStream {
  if (!ComponentMod.renderToPipeableStream) {
    throw new Error('renderToPipeableStream is not implemented')
  }

  // `renderToPipeableStream` has no `signal` option (unlike the Web
  // `renderToReadableStream`), so pull `signal` out of the options and abort
  // the returned pipeable ourselves when it fires. We drop the listener when
  // the passthrough closes so a finished render's `pipeable` isn't retained by
  // the request signal, which can outlive it.
  const { signal, ...renderOptions } = opts ?? {}

  // React writes long rows as strings and its Node reader parses them as
  // written. A byte-mode stream would encode them, so this one is object mode.
  const pt = new Transform({
    objectMode: true,
    transform(chunk: string | Uint8Array, _encoding, callback) {
      // TODO: We can remove this if React starts escaping lone surrogates.
      callback(null, typeof chunk === 'string' ? chunk.toWellFormed() : chunk)
    },
  })
  const pipeable = ComponentMod.renderToPipeableStream!(
    payload,
    clientModules,
    renderOptions
  )

  // If the destination is destroyed before the render ended, React aborts with a
  // generic "The destination stream closed early." error that `onError` can't
  // tell apart from a real render error. Abort first with the reason we already
  // know; the listener is registered before piping so it runs before React's.
  pt.once('close', () => {
    if (!pt.writableEnded) {
      pipeable.abort(new ResponseAborted())
    }
  })

  pipeable.pipe(pt)

  if (signal) {
    if (signal.aborted) {
      pipeable.abort(signal.reason)
    } else {
      const onAbort = () => pipeable.abort(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
      pt.on('close', () => signal.removeEventListener('abort', onAbort))
    }
  }

  return pt
}

export { renderToWebFizzStream } from './stream-ops.web'

export async function renderToNodeFizzStream(
  element: React.ReactElement,
  streamOptions: any,
  options?: { waitForAllReady?: boolean }
): Promise<FizzStreamResult> {
  const pt = new PassThrough()
  const shellReady = createPromiseWithResolvers<void>()
  const allReady = createPromiseWithResolvers<void>()
  const deferPipe = options?.waitForAllReady === true

  const pipeable = getTracer().trace(AppRenderSpan.renderToReadableStream, () =>
    renderToPipeableStream(element, {
      ...streamOptions,
      onHeaders: streamOptions?.onHeaders,
      onShellReady() {
        streamOptions?.onShellReady?.()
        shellReady.resolve()
      },
      onShellError(error: unknown) {
        streamOptions?.onShellError?.(error)
        shellReady.reject(error)
      },
      onAllReady() {
        streamOptions?.onAllReady?.()
        if (deferPipe) {
          pipeable.pipe(pt)
        }
        allReady.resolve()
      },
      onError: streamOptions?.onError,
    })
  )

  await getTracer().trace(
    AppRenderSpan.waitShellReady,
    () => shellReady.promise
  )

  if (!deferPipe) {
    await waitAtLeastOneReactRenderTask()
    pipeable.pipe(pt)
  }

  return {
    stream: pt,
    allReady: allReady.promise,
    abort: (reason?: unknown) => pipeable.abort(reason),
  }
}

export async function resumeToFizzStream(
  element: React.ReactElement,
  postponedState: PostponedState,
  streamOptions: any,
  runInContext?: <T>(fn: () => T) => T
): Promise<FizzStreamResult> {
  const run: <T>(fn: () => T) => T = runInContext ?? ((fn) => fn())

  const pt = new PassThrough()
  const shellReady = createPromiseWithResolvers<void>()
  const allReady = createPromiseWithResolvers<void>()

  const pipeable = await run(() =>
    resumeToPipeableStream(element, postponedState, {
      ...streamOptions,
      onShellReady() {
        streamOptions?.onShellReady?.()
        shellReady.resolve()
      },
      onShellError(error: unknown) {
        streamOptions?.onShellError?.(error)
        shellReady.reject(error)
      },
      onAllReady() {
        streamOptions?.onAllReady?.()
        allReady.resolve()
      },
    })
  )

  pipeable.pipe(pt)
  await shellReady.promise

  return {
    stream: pt,
    allReady: allReady.promise,
    abort: (reason?: unknown) => pipeable.abort(reason),
  }
}

export async function resumeAndAbort(
  element: React.ReactElement,
  postponed: PostponedState | null,
  opts: any
): Promise<AnyStream> {
  const pt = new PassThrough()
  const pipeable = await resumeToPipeableStream(
    element,
    postponed as PostponedState,
    opts
  )
  pipeable.pipe(pt)
  pipeable.abort(opts?.signal?.reason)
  return pt
}

// ---------------------------------------------------------------------------
// Continue function wrappers
// Bridge Node Readable → web, apply existing web transforms, Readable.fromWeb()
// ---------------------------------------------------------------------------

export async function continueFizzStream(
  renderStream: AnyStream,
  {
    suffix,
    inlinedDataStream,
    waitForAllReady,
    allReady,
    deploymentId,
    getServerInsertedHTML,
    getServerInsertedMetadata,
    validateRootLayout,
  }: import('./stream-ops.web').ContinueFizzStreamOptions
): Promise<Readable> {
  // Suffix itself might contain close tags at the end, so we need to split it.
  const suffixUnclosed = suffix ? suffix.split(CLOSE_TAG, 1)[0] : null

  if (waitForAllReady) {
    if (allReady) {
      await allReady
    }
  } else {
    // Otherwise, we want to make sure Fizz is done with all microtasky work
    // before we start pulling the stream and cause a flush.
    await waitAtLeastOneReactRenderTask()
  }

  if (
    !validateRootLayout &&
    (suffixUnclosed == null || suffixUnclosed.length === 0)
  ) {
    const flightSource = inlinedDataStream
      ? webToReadable(inlinedDataStream)
      : null
    let dplDone = !deploymentId
    const dplBuf = deploymentId
      ? Buffer.from(` data-dpl-id="${deploymentId}"`)
      : null
    let iconChunkIndex = -1
    let iconDone = false
    let bodyCloseFound = false
    let mergePromise: Promise<void> | null = null
    let flightEnded = !flightSource
    const bufferedChunks: Array<Uint8Array> = []
    let bufferedBytes = 0
    let flushScheduled = false
    let pendingMeta: Promise<void> | null = null

    function pushDeferredBodyClose(
      stream: Transform,
      chunk: string | Uint8Array
    ) {
      if (stream.destroyed) return
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      if (bodyCloseFound) {
        stream.push(bytes)
        return
      }
      const index = indexOfUint8Array(bytes, ENCODED_TAGS.CLOSED.BODY_AND_HTML)
      if (index > -1) {
        bodyCloseFound = true
        if (bytes.length === ENCODED_TAGS.CLOSED.BODY_AND_HTML.length) {
          return
        }
        stream.push(bytes.subarray(0, index))
        if (bytes.length > ENCODED_TAGS.CLOSED.BODY_AND_HTML.length + index) {
          stream.push(
            bytes.subarray(index + ENCODED_TAGS.CLOSED.BODY_AND_HTML.length)
          )
        }
      } else {
        stream.push(bytes)
      }
    }

    function startFlightMerge(stream: Transform): Promise<void> | null {
      if (mergePromise || !flightSource || stream.destroyed) {
        return mergePromise
      }
      mergePromise = atLeastOneTask().then(() => {
        if (stream.destroyed) return
        return typeof flightSource.on === 'function'
          ? drainNodeReadable(
              flightSource,
              stream,
              pushDeferredBodyClose,
              () => {
                flightEnded = true
              }
            )
          : (async () => {
              try {
                const iterator = flightSource[Symbol.asyncIterator]()
                while (true) {
                  const { done, value } = await iterator.next()
                  if (done || stream.destroyed) {
                    flightEnded = true
                    return
                  }
                  pushDeferredBodyClose(stream, value)
                }
              } catch (err) {
                if (!stream.destroyed) {
                  stream.destroy(err as Error)
                }
              }
            })()
      })
      return mergePromise
    }

    function emitHtmlChunk(
      stream: Transform,
      chunk: Uint8Array
    ): Promise<void> | undefined {
      if (stream.destroyed) return
      if (!dplDone && dplBuf) {
        const htmlTagIndex = indexOfUint8Array(chunk, ENCODED_TAGS.OPENING.HTML)
        if (htmlTagIndex !== -1) {
          const pos = htmlTagIndex + ENCODED_TAGS.OPENING.HTML.length
          const modified = Buffer.allocUnsafe(chunk.length + dplBuf.length)
          modified.set(chunk.subarray(0, pos))
          modified.set(dplBuf, pos)
          modified.set(chunk.subarray(pos), pos + dplBuf.length)
          chunk = modified
          dplDone = true
        }
      }

      iconChunkIndex++
      if (!iconDone) {
        const iconMarkIndex = indexOfUint8Array(
          chunk,
          ENCODED_TAGS.META.ICON_MARK
        )
        if (iconMarkIndex !== -1) {
          let iconMarkLength = ENCODED_TAGS.META.ICON_MARK.length
          if (chunk[iconMarkIndex + iconMarkLength] === 47) {
            iconMarkLength += 2
          } else {
            iconMarkLength++
          }

          if (
            iconChunkIndex === 0 &&
            iconMarkIndex < indexOfUint8Array(chunk, ENCODED_TAGS.CLOSED.HEAD)
          ) {
            const replaced = Buffer.allocUnsafe(chunk.length - iconMarkLength)
            replaced.set(chunk.subarray(0, iconMarkIndex))
            replaced.set(
              chunk.subarray(iconMarkIndex + iconMarkLength),
              iconMarkIndex
            )
            chunk = replaced
            iconDone = true
          } else {
            iconDone = true
            try {
              const insertion: Promise<string> | string =
                getServerInsertedMetadata()
              if (typeof insertion === 'string') {
                chunk = spliceIconInsertion(
                  chunk,
                  iconMarkIndex,
                  iconMarkLength,
                  insertion
                )
              } else {
                return insertion.then(
                  (resolved) => {
                    if (stream.destroyed) return
                    const replaced = spliceIconInsertion(
                      chunk,
                      iconMarkIndex,
                      iconMarkLength,
                      resolved
                    )
                    pushDeferredBodyClose(stream, replaced)
                    startFlightMerge(stream)
                  },
                  (err) => {
                    stream.destroy(err as Error)
                  }
                )
              }
            } catch (err) {
              stream.destroy(err as Error)
              return
            }
          }
        }
      }

      pushDeferredBodyClose(stream, chunk)
      startFlightMerge(stream)
    }

    function flushBuffered(stream: Transform) {
      const count = bufferedChunks.length
      if (count === 0 || stream.destroyed) return
      let merged: Uint8Array
      if (count === 1) {
        merged = bufferedChunks[0]
        bufferedChunks.length = 0
        bufferedBytes = 0
      } else {
        merged = Buffer.allocUnsafe(bufferedBytes)
        let offset = 0
        for (let i = 0; i < count; i++) {
          const part = bufferedChunks[i]
          merged.set(part, offset)
          offset += part.byteLength
        }
        bufferedChunks.length = 0
        bufferedBytes = 0
      }

      if (pendingMeta) {
        const nextPending = pendingMeta.then(() =>
          emitHtmlChunk(stream, merged)
        )
        pendingMeta = nextPending
        nextPending.then(() => {
          if (pendingMeta === nextPending) {
            pendingMeta = null
          }
        })
      } else {
        const maybePromise = emitHtmlChunk(stream, merged)
        if (maybePromise) {
          pendingMeta = maybePromise
          maybePromise.then(() => {
            if (pendingMeta === maybePromise) {
              pendingMeta = null
            }
          })
        }
      }
    }

    const fused = new Transform({
      transform(chunk: Uint8Array, _encoding, callback) {
        bufferedChunks.push(chunk)
        bufferedBytes += chunk.byteLength
        if (!flushScheduled) {
          flushScheduled = true
          queueMicrotask(() => {
            flushScheduled = false
            flushBuffered(this)
          })
        }
        callback()
      },
      flush(callback) {
        flushBuffered(this)
        Promise.resolve(pendingMeta)
          .then(() =>
            flightEnded || this.destroyed ? undefined : startFlightMerge(this)
          )
          .then(
            () => {
              if (!this.destroyed) {
                this.push(ENCODED_TAGS.CLOSED.BODY_AND_HTML)
              }
              callback()
            },
            (err) => callback(err as Error)
          )
      },
    })

    webToReadable(renderStream).pipe(fused)
    const headInsertion = createHeadInsertionTransform(getServerInsertedHTML)
    fused.on('error', (err) => headInsertion.destroy(err))
    fused.pipe(headInsertion)
    headInsertion.once('close', () => {
      if (!headInsertion.writableEnded) {
        if (!fused.destroyed) {
          fused.destroy()
        }
        if (
          flightSource &&
          !flightSource.destroyed &&
          !flightSource.readableEnded
        ) {
          flightSource.destroy()
        }
      }
    })
    return headInsertion
  }

  // Fallback pipeline when dev-only `validateRootLayout` or a custom `suffix`
  // is present.
  const buffered = createNodeBufferedTransformStream()
  webToReadable(renderStream).pipe(buffered)

  let source: Readable = buffered

  if (deploymentId) {
    const dplId = createHtmlDataDplIdTransform(deploymentId)
    source.pipe(dplId)
    source = dplId
  }

  // Metadata (icon mark replacement)
  const metadata = createMetadataTransform(getServerInsertedMetadata)
  source.pipe(metadata)
  source = metadata

  // Insert suffix content
  if (suffixUnclosed != null && suffixUnclosed.length > 0) {
    const deferredSuffix = createDeferredSuffixTransform(suffixUnclosed)
    source.pipe(deferredSuffix)
    source = deferredSuffix
  }

  // Flight data injection – interleaves RSC data chunks with the HTML stream
  let flightInjection: Transform | null = null
  if (inlinedDataStream) {
    flightInjection = createFlightDataInjectionTransform(
      webToReadable(inlinedDataStream),
      true
    )
    source.pipe(flightInjection)
    source = flightInjection
  }

  if (validateRootLayout) {
    const rootLayoutValidator = createRootLayoutValidatorTransform()
    source.pipe(rootLayoutValidator)
    source = rootLayoutValidator
  }

  // Close tags should always be deferred to the end
  const moveSuffix = createMoveSuffixTransform()
  source.pipe(moveSuffix)
  source = moveSuffix

  // Head insertion – inserts server-generated HTML before </head>
  const headInsertion = createHeadInsertionTransform(getServerInsertedHTML)
  source.pipe(headInsertion)
  source = headInsertion

  if (flightInjection) {
    const injection = flightInjection
    headInsertion.once('close', () => {
      if (!headInsertion.writableEnded && !injection.destroyed) {
        injection.destroy()
      }
    })
  }

  return source
}

export async function continueStaticPrerender(
  prerenderStream: AnyStream,
  opts: import('./stream-ops.web').ContinueStaticPrerenderOptions
): Promise<AnyStream> {
  const webResult = await webContinueStaticPrerender(
    nodeReadableToWebReadableStream(prerenderStream),
    {
      ...opts,
      inlinedDataStream: nodeReadableToWebReadableStream(
        opts.inlinedDataStream
      ),
    }
  )
  return webToReadable(webResult)
}

export async function continueDynamicPrerender(
  prerenderStream: AnyStream,
  opts: {
    getServerInsertedHTML: () => Promise<string>
    getServerInsertedMetadata: () => Promise<string>
    deploymentId: string | undefined
  }
): Promise<AnyStream> {
  const webResult = await webContinueDynamicPrerender(
    nodeReadableToWebReadableStream(prerenderStream),
    opts
  )
  return webToReadable(webResult)
}

export async function continueStaticFallbackPrerender(
  prerenderStream: AnyStream,
  opts: import('./stream-ops.web').ContinueStaticFallbackPrerenderOptions<AnyStream>
): Promise<AnyStream> {
  const webResult = await webContinueStaticFallbackPrerender(
    nodeReadableToWebReadableStream(prerenderStream),
    {
      ...opts,
      inlinedDataStream: nodeReadableToWebReadableStream(
        opts.inlinedDataStream
      ),
    }
  )
  return webToReadable(webResult)
}

export async function continueDynamicHTMLResumeNode(
  renderStream: AnyStream,
  {
    delayDataUntilFirstHtmlChunk,
    inlinedDataStream,
    getServerInsertedHTML,
    getServerInsertedMetadata,
    deploymentId,
  }: import('./stream-ops.web').ContinueDynamicHTMLResumeOptions
): Promise<AnyStream> {
  await waitAtLeastOneReactRenderTask()

  let dplDone = !deploymentId
  const dplBuf = deploymentId
    ? Buffer.from(` data-dpl-id="${deploymentId}"`)
    : null
  const bufferedChunks: Array<Uint8Array> = []
  let bufferedBytes = 0
  let flushScheduled = false

  function flushBuffered(stream: Transform) {
    const count = bufferedChunks.length
    if (count === 0 || stream.destroyed) return
    let merged: Uint8Array
    if (count === 1) {
      merged = bufferedChunks[0]
      bufferedChunks.length = 0
      bufferedBytes = 0
    } else {
      merged = Buffer.allocUnsafe(bufferedBytes)
      let offset = 0
      for (let i = 0; i < count; i++) {
        const part = bufferedChunks[i]
        merged.set(part, offset)
        offset += part.byteLength
      }
      bufferedChunks.length = 0
      bufferedBytes = 0
    }
    if (!dplDone && dplBuf) {
      const htmlTagIndex = indexOfUint8Array(merged, ENCODED_TAGS.OPENING.HTML)
      if (htmlTagIndex !== -1) {
        const pos = htmlTagIndex + ENCODED_TAGS.OPENING.HTML.length
        const modified = Buffer.allocUnsafe(merged.length + dplBuf.length)
        modified.set(merged.subarray(0, pos))
        modified.set(dplBuf, pos)
        modified.set(merged.subarray(pos), pos + dplBuf.length)
        merged = modified
        dplDone = true
      }
    }
    stream.push(merged)
  }

  const stage1 = new Transform({
    transform(chunk: Uint8Array, _encoding, callback) {
      bufferedChunks.push(chunk)
      bufferedBytes += chunk.byteLength
      if (!flushScheduled) {
        flushScheduled = true
        queueMicrotask(() => {
          flushScheduled = false
          flushBuffered(this)
        })
      }
      callback()
    },
    flush(callback) {
      flushBuffered(this)
      callback()
    },
  })

  webToReadable(renderStream).pipe(stage1)
  const headInsertion = createHeadInsertionTransform(getServerInsertedHTML)
  stage1.on('error', (err) => headInsertion.destroy(err))
  stage1.pipe(headInsertion)

  const flightSource = webToReadable(inlinedDataStream)
  let iconChunkIndex = -1
  let iconDone = false
  let bodyCloseFound = false
  let htmlStreamFinished = false
  let mergePromise: Promise<void> | null = null
  let flightEnded = false

  function pushDeferredBodyClose(
    stream: Transform,
    chunk: string | Uint8Array
  ) {
    if (stream.destroyed) return
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    if (bodyCloseFound) {
      stream.push(bytes)
      return
    }
    const index = indexOfUint8Array(bytes, ENCODED_TAGS.CLOSED.BODY_AND_HTML)
    if (index > -1) {
      bodyCloseFound = true
      if (bytes.length === ENCODED_TAGS.CLOSED.BODY_AND_HTML.length) {
        return
      }
      stream.push(bytes.subarray(0, index))
      if (bytes.length > ENCODED_TAGS.CLOSED.BODY_AND_HTML.length + index) {
        stream.push(
          bytes.subarray(index + ENCODED_TAGS.CLOSED.BODY_AND_HTML.length)
        )
      }
    } else {
      stream.push(bytes)
    }
  }

  function startFlightMerge(stream: Transform): Promise<void> | null {
    if (mergePromise || stream.destroyed) {
      return mergePromise
    }
    if (delayDataUntilFirstHtmlChunk && typeof flightSource.on === 'function') {
      mergePromise = atLeastOneTask().then(() => {
        if (stream.destroyed) return
        return drainNodeReadable(
          flightSource,
          stream,
          pushDeferredBodyClose,
          () => {
            flightEnded = true
          }
        )
      })
      return mergePromise
    }
    mergePromise = (async () => {
      if (delayDataUntilFirstHtmlChunk) {
        await atLeastOneTask()
      }
      if (stream.destroyed) {
        return
      }
      try {
        const iterator = flightSource[Symbol.asyncIterator]()
        while (true) {
          const { done, value } = await iterator.next()
          if (done || stream.destroyed) {
            flightEnded = true
            return
          }
          if (!delayDataUntilFirstHtmlChunk && !htmlStreamFinished) {
            await atLeastOneTask()
          }
          if (stream.destroyed) {
            return
          }
          pushDeferredBodyClose(stream, value)
        }
      } catch (err) {
        if (!stream.destroyed) {
          stream.destroy(err as Error)
        }
      }
    })()
    return mergePromise
  }

  const stage3 = new Transform({
    transform(chunk: Uint8Array, _encoding, callback) {
      iconChunkIndex++
      if (!iconDone) {
        const iconMarkIndex = indexOfUint8Array(
          chunk,
          ENCODED_TAGS.META.ICON_MARK
        )
        if (iconMarkIndex !== -1) {
          let iconMarkLength = ENCODED_TAGS.META.ICON_MARK.length
          if (chunk[iconMarkIndex + iconMarkLength] === 47) {
            iconMarkLength += 2
          } else {
            iconMarkLength++
          }

          if (
            iconChunkIndex === 0 &&
            iconMarkIndex < indexOfUint8Array(chunk, ENCODED_TAGS.CLOSED.HEAD)
          ) {
            const replaced = Buffer.allocUnsafe(chunk.length - iconMarkLength)
            replaced.set(chunk.subarray(0, iconMarkIndex))
            replaced.set(
              chunk.subarray(iconMarkIndex + iconMarkLength),
              iconMarkIndex
            )
            chunk = replaced
            iconDone = true
          } else {
            iconDone = true
            try {
              const insertion: Promise<string> | string =
                getServerInsertedMetadata()
              if (typeof insertion === 'string') {
                chunk = spliceIconInsertion(
                  chunk,
                  iconMarkIndex,
                  iconMarkLength,
                  insertion
                )
              } else {
                insertion.then(
                  (resolved) => {
                    try {
                      const replaced = spliceIconInsertion(
                        chunk,
                        iconMarkIndex,
                        iconMarkLength,
                        resolved
                      )
                      pushDeferredBodyClose(this, replaced)
                      if (delayDataUntilFirstHtmlChunk) {
                        startFlightMerge(this)
                      }
                      callback()
                    } catch (err) {
                      callback(err as Error)
                    }
                  },
                  (err) => callback(err as Error)
                )
                return
              }
            } catch (err) {
              callback(err as Error)
              return
            }
          }
        }
      }

      pushDeferredBodyClose(this, chunk)
      if (delayDataUntilFirstHtmlChunk) {
        startFlightMerge(this)
      }
      callback()
    },
    flush(callback) {
      htmlStreamFinished = true
      ;(flightEnded || this.destroyed
        ? Promise.resolve()
        : startFlightMerge(this) || Promise.resolve()
      ).then(
        () => {
          if (!this.destroyed) {
            this.push(ENCODED_TAGS.CLOSED.BODY_AND_HTML)
          }
          callback()
        },
        (err) => callback(err as Error)
      )
    },
  })

  if (!delayDataUntilFirstHtmlChunk) {
    startFlightMerge(stage3)
  }
  stage3.once('close', () => {
    if (
      !stage3.writableEnded &&
      !flightSource.destroyed &&
      !flightSource.readableEnded
    ) {
      flightSource.destroy()
    }
  })
  headInsertion.on('error', (err) => stage3.destroy(err))
  headInsertion.pipe(stage3)
  return stage3
}

export async function continueDynamicHTMLResumeWeb(
  renderStream: AnyStream,
  opts: import('./stream-ops.web').ContinueDynamicHTMLResumeOptions
): Promise<AnyStream> {
  const webResult = await webContinueDynamicHTMLResume(
    nodeReadableToWebReadableStream(renderStream),
    {
      ...opts,
      inlinedDataStream: nodeReadableToWebReadableStream(
        opts.inlinedDataStream
      ),
    }
  )
  return webToReadable(webResult)
}

// ---------------------------------------------------------------------------
// Utility functions (Node-native)
// ---------------------------------------------------------------------------

export function chainStreams(...streams: AnyStream[]): AnyStream {
  if (streams.length === 0) {
    const pt = new PassThrough()
    pt.end()
    return pt
  }

  if (streams.length === 1) {
    return streams[0]
  }

  const out = new PassThrough()
  let i = 0
  let current: Readable | null = null

  function pipeNext() {
    if (out.destroyed) {
      return
    }
    if (i >= streams.length) {
      current = null
      out.end()
      return
    }
    const next = webToReadable(streams[i++])
    current = next
    next.pipe(out, { end: false })
    next.once('end', pipeNext)
    next.once('error', (err) => out.destroy(err))
  }

  out.once('close', () => {
    if (out.writableEnded) {
      return
    }
    if (current) {
      current.removeListener('end', pipeNext)
      current.unpipe(out)
      if (!current.destroyed && !current.readableEnded) {
        current.destroy()
      }
      current = null
    }
    while (i < streams.length) {
      const remaining = streams[i++]
      if (remaining instanceof Readable) {
        if (!remaining.destroyed && !remaining.readableEnded) {
          remaining.destroy()
        }
      } else {
        void remaining.cancel().catch(() => {})
      }
    }
  })

  pipeNext()
  return out
}

export async function streamToBuffer(stream: AnyStream): Promise<Buffer> {
  return webStreamToBuffer(nodeReadableToWebReadableStream(stream))
}

export async function streamToString(stream: AnyStream): Promise<string> {
  return webStreamToString(nodeReadableToWebReadableStream(stream))
}

export function createWebInlinedDataStream(
  source: AnyStream,
  nonce: string | undefined,
  formState: unknown | null,
  externalBrowserRuntime: boolean = false
): AnyStream {
  const webSource = nodeReadableToWebReadableStream(source)
  const webResult = createInlinedDataReadableStream(
    webSource,
    nonce,
    formState,
    externalBrowserRuntime
  )
  return webToReadable(webResult)
}

export type InlineRuntimePrefetchResult = Array<Uint8Array> | 'shell' | null

export type InlineRuntimePrefetch =
  | ReadableStream<Uint8Array>
  | Promise<InlineRuntimePrefetchResult>
  | {
      promise: Promise<InlineRuntimePrefetchResult>
      cancel: () => void
    }

export function createNodeInlinedDataStream(
  source: AnyStream,
  nonce: string | undefined,
  formState: unknown | null,
  externalBrowserRuntime: boolean = false,
  runtimePrefetch?: InlineRuntimePrefetch
): AnyStream {
  const markup = createFlightMarkup(nonce, externalBrowserRuntime)

  const dataStream = webToReadable(source)
  const pt = new PassThrough()

  pt.push(Buffer.from(markup.initial(formState, runtimePrefetch !== undefined)))

  pullFlightData(dataStream, pt, nonce, externalBrowserRuntime, runtimePrefetch)

  return pt
}

const INLINE_FLIGHT_PAYLOAD_DATA = 1
const INLINE_FLIGHT_PAYLOAD_BINARY = 3
const INLINE_FLIGHT_PAYLOAD_RUNTIME_PREFETCH = 4
const INLINE_FLIGHT_DATA_SCRIPT_END = Buffer.from('"])</script>')
const INLINE_FLIGHT_DATA_TEMPLATE_END = Buffer.from('&quot;]"></template>')

const HEX_BYTES = new Uint8Array([
  48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 97, 98, 99, 100, 101, 102,
])

// Lookup table mapping UTF-8 bytes for JSON + HTML script-context escaping:
//   0    = pass through unchanged
//   1    = 6-byte `\u00XX` escape (control chars, `&`, `<`, `>`)
//   2    = 0xE2 lead byte (check for U+2028 / U+2029 line separators)
//   >=34 = 2-byte `\X` escape where the value is the escaped ASCII byte
const SCRIPT_ESCAPE_LUT = (() => {
  const lut = new Uint8Array(256)
  for (let i = 0; i < 32; i++) lut[i] = 1
  lut[8] = 98 // \b
  lut[9] = 116 // \t
  lut[10] = 110 // \n
  lut[12] = 102 // \f
  lut[13] = 114 // \r
  lut[34] = 34 // \"
  lut[38] = 1 // & -> \u0026
  lut[60] = 1 // < -> \u003c
  lut[62] = 1 // > -> \u003e
  lut[92] = 92 // \\
  lut[226] = 2 // 0xE2 -> U+2028 / U+2029 check
  return lut
})()

// Extends SCRIPT_ESCAPE_LUT with HTML attribute escaping for `<template>` mode:
//   3 = `"` -> `\&quot;` (7 bytes)
//   4 = `'` -> `&#39;` (5 bytes)
const TEMPLATE_ESCAPE_LUT = (() => {
  const lut = new Uint8Array(SCRIPT_ESCAPE_LUT)
  lut[34] = 3
  lut[39] = 4
  return lut
})()

// Synchronous out-parameter updated by `escapeScriptBytes`/`escapeTemplateBytes`
// so U+2028/U+2029 sequences spanning the block `end` boundary report the exact
// next input index without allocating a return tuple.
let lastEscapeIndex = 0

function escapeScriptBytes(
  src: Uint8Array,
  out: Uint8Array,
  p: number,
  j: number,
  end: number,
  len: number
): number {
  const lut = SCRIPT_ESCAPE_LUT
  const hex = HEX_BYTES
  const end8 = end - 7
  while (j < end8) {
    let c: number
    let v: number
    const c0 = src[j]
    const v0 = lut[c0]
    if (v0 !== 0) {
      j++
      if (v0 >= 34) {
        out[p] = 92
        out[p + 1] = v0
        p += 2
        continue
      }
      c = c0
      v = v0
    } else {
      out[p] = c0
      const c1 = src[j + 1]
      const v1 = lut[c1]
      if (v1 !== 0) {
        p++
        j += 2
        if (v1 >= 34) {
          out[p] = 92
          out[p + 1] = v1
          p += 2
          continue
        }
        c = c1
        v = v1
      } else {
        out[p + 1] = c1
        const c2 = src[j + 2]
        const v2 = lut[c2]
        if (v2 !== 0) {
          p += 2
          j += 3
          if (v2 >= 34) {
            out[p] = 92
            out[p + 1] = v2
            p += 2
            continue
          }
          c = c2
          v = v2
        } else {
          out[p + 2] = c2
          const c3 = src[j + 3]
          const v3 = lut[c3]
          if (v3 !== 0) {
            p += 3
            j += 4
            if (v3 >= 34) {
              out[p] = 92
              out[p + 1] = v3
              p += 2
              continue
            }
            c = c3
            v = v3
          } else {
            out[p + 3] = c3
            const c4 = src[j + 4]
            const v4 = lut[c4]
            if (v4 !== 0) {
              p += 4
              j += 5
              if (v4 >= 34) {
                out[p] = 92
                out[p + 1] = v4
                p += 2
                continue
              }
              c = c4
              v = v4
            } else {
              out[p + 4] = c4
              const c5 = src[j + 5]
              const v5 = lut[c5]
              if (v5 !== 0) {
                p += 5
                j += 6
                if (v5 >= 34) {
                  out[p] = 92
                  out[p + 1] = v5
                  p += 2
                  continue
                }
                c = c5
                v = v5
              } else {
                out[p + 5] = c5
                const c6 = src[j + 6]
                const v6 = lut[c6]
                if (v6 !== 0) {
                  p += 6
                  j += 7
                  if (v6 >= 34) {
                    out[p] = 92
                    out[p + 1] = v6
                    p += 2
                    continue
                  }
                  c = c6
                  v = v6
                } else {
                  out[p + 6] = c6
                  const c7 = src[j + 7]
                  const v7 = lut[c7]
                  if (v7 === 0) {
                    out[p + 7] = c7
                    p += 8
                    j += 8
                    continue
                  }
                  p += 7
                  j += 8
                  if (v7 >= 34) {
                    out[p] = 92
                    out[p + 1] = v7
                    p += 2
                    continue
                  }
                  c = c7
                  v = v7
                }
              }
            }
          }
        }
      }
    }

    if (v === 1) {
      out[p] = 92
      out[p + 1] = 117
      out[p + 2] = 48
      out[p + 3] = 48
      out[p + 4] = hex[c >> 4]
      out[p + 5] = hex[c & 15]
      p += 6
    } else {
      if (j + 1 < len && src[j] === 128) {
        const c2 = src[j + 1]
        if (c2 === 168 || c2 === 169) {
          out[p] = 92
          out[p + 1] = 117
          out[p + 2] = 50
          out[p + 3] = 48
          out[p + 4] = 50
          out[p + 5] = c2 === 168 ? 56 : 57
          p += 6
          j += 2
          continue
        }
      }
      out[p++] = 226
    }
  }

  for (; j < end; j++) {
    const c = src[j]
    const v = lut[c]
    if (v === 0) {
      out[p++] = c
    } else if (v >= 34) {
      out[p] = 92
      out[p + 1] = v
      p += 2
    } else if (v === 1) {
      out[p] = 92
      out[p + 1] = 117
      out[p + 2] = 48
      out[p + 3] = 48
      out[p + 4] = hex[c >> 4]
      out[p + 5] = hex[c & 15]
      p += 6
    } else {
      if (j + 2 < len && src[j + 1] === 128) {
        const c2 = src[j + 2]
        if (c2 === 168 || c2 === 169) {
          out[p] = 92
          out[p + 1] = 117
          out[p + 2] = 50
          out[p + 3] = 48
          out[p + 4] = 50
          out[p + 5] = c2 === 168 ? 56 : 57
          p += 6
          j += 2
          continue
        }
      }
      out[p++] = 226
    }
  }

  lastEscapeIndex = j
  return p
}

function escapeTemplateBytes(
  src: Uint8Array,
  out: Uint8Array,
  p: number,
  j: number,
  end: number,
  len: number
): number {
  const lut = TEMPLATE_ESCAPE_LUT
  const hex = HEX_BYTES
  const end4 = end - 3
  while (j < end4) {
    let c: number
    let v: number
    const c0 = src[j]
    const v0 = lut[c0]
    if (v0 !== 0) {
      j++
      c = c0
      v = v0
    } else {
      out[p] = c0
      const c1 = src[j + 1]
      const v1 = lut[c1]
      if (v1 !== 0) {
        p++
        j += 2
        c = c1
        v = v1
      } else {
        out[p + 1] = c1
        const c2 = src[j + 2]
        const v2 = lut[c2]
        if (v2 !== 0) {
          p += 2
          j += 3
          c = c2
          v = v2
        } else {
          out[p + 2] = c2
          const c3 = src[j + 3]
          const v3 = lut[c3]
          if (v3 === 0) {
            out[p + 3] = c3
            p += 4
            j += 4
            continue
          }
          p += 3
          j += 4
          c = c3
          v = v3
        }
      }
    }

    if (v === 3) {
      out[p] = 92
      out[p + 1] = 38
      out[p + 2] = 113
      out[p + 3] = 117
      out[p + 4] = 111
      out[p + 5] = 116
      out[p + 6] = 59
      p += 7
    } else if (v >= 34) {
      out[p] = 92
      out[p + 1] = v
      p += 2
    } else if (v === 1) {
      out[p] = 92
      out[p + 1] = 117
      out[p + 2] = 48
      out[p + 3] = 48
      out[p + 4] = hex[c >> 4]
      out[p + 5] = hex[c & 15]
      p += 6
    } else if (v === 4) {
      out[p] = 38
      out[p + 1] = 35
      out[p + 2] = 51
      out[p + 3] = 57
      out[p + 4] = 59
      p += 5
    } else {
      if (j + 1 < len && src[j] === 128) {
        const c2 = src[j + 1]
        if (c2 === 168 || c2 === 169) {
          out[p] = 92
          out[p + 1] = 117
          out[p + 2] = 50
          out[p + 3] = 48
          out[p + 4] = 50
          out[p + 5] = c2 === 168 ? 56 : 57
          p += 6
          j += 2
          continue
        }
      }
      out[p++] = 226
    }
  }

  for (; j < end; j++) {
    const c = src[j]
    const v = lut[c]
    if (v === 0) {
      out[p++] = c
    } else if (v === 3) {
      out[p] = 92
      out[p + 1] = 38
      out[p + 2] = 113
      out[p + 3] = 117
      out[p + 4] = 111
      out[p + 5] = 116
      out[p + 6] = 59
      p += 7
    } else if (v >= 34) {
      out[p] = 92
      out[p + 1] = v
      p += 2
    } else if (v === 1) {
      out[p] = 92
      out[p + 1] = 117
      out[p + 2] = 48
      out[p + 3] = 48
      out[p + 4] = hex[c >> 4]
      out[p + 5] = hex[c & 15]
      p += 6
    } else if (v === 4) {
      out[p] = 38
      out[p + 1] = 35
      out[p + 2] = 51
      out[p + 3] = 57
      out[p + 4] = 59
      p += 5
    } else {
      if (j + 2 < len && src[j + 1] === 128) {
        const c2 = src[j + 2]
        if (c2 === 168 || c2 === 169) {
          out[p] = 92
          out[p + 1] = 117
          out[p + 2] = 50
          out[p + 3] = 48
          out[p + 4] = 50
          out[p + 5] = c2 === 168 ? 56 : 57
          p += 6
          j += 2
          continue
        }
      }
      out[p++] = 226
    }
  }

  lastEscapeIndex = j
  return p
}

function finalizeInlineFlightBuffer(
  outBuf: Buffer,
  suffix: Buffer,
  pos: number,
  cap: number
): Buffer {
  suffix.copy(outBuf, pos)
  const finalLen = pos + suffix.length
  if (cap - finalLen > 65536 && cap > finalLen + (finalLen >> 1)) {
    const exact = Buffer.allocUnsafe(finalLen)
    outBuf.copy(exact, 0, 0, finalLen)
    return exact
  }
  return outBuf.subarray(0, finalLen)
}

function escapeInlineFlightSingle(
  srcIn: Uint8Array,
  prefix: Buffer,
  suffix: Buffer,
  isTemplate: boolean
): Buffer {
  const src =
    srcIn.constructor === Uint8Array
      ? srcIn
      : new Uint8Array(srcIn.buffer, srcIn.byteOffset, srcIn.byteLength)
  const len = src.length
  let cap = prefix.length + len + (len >> 2) + 64 + suffix.length
  let outBuf = Buffer.allocUnsafe(cap)
  let out = new Uint8Array(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength)
  let p = prefix.length
  let j = 0
  const maxMult = isTemplate ? 7 : 6
  prefix.copy(outBuf, 0)

  while (j < len) {
    let safe = Math.floor((cap - suffix.length - p) / maxMult)
    if (safe <= 0) {
      const needed = p + (len - j) * 2 + suffix.length + 64
      // Use multiplication rather than bit-shift so growth past 1 GiB cannot wrap negative.
      cap *= 2
      if (cap < needed) cap = needed
      const nextBuf = Buffer.allocUnsafe(cap)
      outBuf.copy(nextBuf, 0, 0, p)
      outBuf = nextBuf
      out = new Uint8Array(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength)
      safe = Math.floor((cap - suffix.length - p) / maxMult)
    }
    const end = j + safe > len ? len : j + safe
    p = isTemplate
      ? escapeTemplateBytes(src, out, p, j, end, len)
      : escapeScriptBytes(src, out, p, j, end, len)
    j = lastEscapeIndex
  }

  return finalizeInlineFlightBuffer(outBuf, suffix, p, cap)
}

function escapeInlineFlightSegments(
  segments: Array<string | Uint8Array>,
  prefix: Buffer,
  suffix: Buffer,
  isTemplate: boolean
): Buffer {
  if (segments.length === 1 && typeof segments[0] !== 'string') {
    return escapeInlineFlightSingle(segments[0], prefix, suffix, isTemplate)
  }

  let total = 0
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    total +=
      typeof seg === 'string' ? Buffer.byteLength(seg, 'utf8') : seg.byteLength
  }

  let cap = prefix.length + total + (total >> 2) + 64 + suffix.length
  let outBuf = Buffer.allocUnsafe(cap)
  let out = new Uint8Array(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength)
  let p = prefix.length
  const maxMult = isTemplate ? 7 : 6
  prefix.copy(outBuf, 0)

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    if (typeof seg === 'string') {
      const byteLen = Buffer.byteLength(seg, 'utf8')
      if (p + byteLen + suffix.length > cap) {
        const needed = p + byteLen + suffix.length + 64
        while (cap < needed) cap *= 2
        const nextBuf = Buffer.allocUnsafe(cap)
        outBuf.copy(nextBuf, 0, 0, p)
        outBuf = nextBuf
        out = new Uint8Array(
          outBuf.buffer,
          outBuf.byteOffset,
          outBuf.byteLength
        )
      }
      p += outBuf.write(seg, p, byteLen, 'utf8')
    } else {
      const src =
        seg.constructor === Uint8Array
          ? seg
          : new Uint8Array(seg.buffer, seg.byteOffset, seg.byteLength)
      const len = src.length
      let j = 0
      while (j < len) {
        let safe = Math.floor((cap - suffix.length - p) / maxMult)
        if (safe <= 0) {
          const needed = p + (len - j) * 2 + suffix.length + 64
          cap *= 2
          if (cap < needed) cap = needed
          const nextBuf = Buffer.allocUnsafe(cap)
          outBuf.copy(nextBuf, 0, 0, p)
          outBuf = nextBuf
          out = new Uint8Array(
            outBuf.buffer,
            outBuf.byteOffset,
            outBuf.byteLength
          )
          safe = Math.floor((cap - suffix.length - p) / maxMult)
        }
        const end = j + safe > len ? len : j + safe
        p = isTemplate
          ? escapeTemplateBytes(src, out, p, j, end, len)
          : escapeScriptBytes(src, out, p, j, end, len)
        j = lastEscapeIndex
      }
    }
  }

  return finalizeInlineFlightBuffer(outBuf, suffix, p, cap)
}

function encodeInlineFlightData(
  fragments: string[],
  start: Buffer,
  end: Buffer
): Buffer {
  let byteLength = start.length + end.length
  for (const fragment of fragments) {
    byteLength += Buffer.byteLength(fragment)
  }

  const buffer = Buffer.allocUnsafe(byteLength)
  start.copy(buffer)
  let offset = start.length
  for (const fragment of fragments) {
    offset += buffer.write(fragment, offset, buffer.length - offset, 'utf8')
  }
  end.copy(buffer, offset)
  return buffer
}

async function pullFlightData(
  dataStream: Readable,
  output: PassThrough,
  nonce: string | undefined,
  externalBrowserRuntime: boolean,
  runtimePrefetch?: InlineRuntimePrefetch
): Promise<void> {
  const start = externalBrowserRuntime
    ? `<template ${FLIGHT_DATA_ATTRIBUTE}="[`
    : `${nonce ? `<script nonce="${htmlEscapeAttributeString(nonce)}">` : '<script>'}self.__next_f.push([`
  const quote = externalBrowserRuntime ? '&quot;' : '"'
  const end = externalBrowserRuntime
    ? INLINE_FLIGHT_DATA_TEMPLATE_END
    : INLINE_FLIGHT_DATA_SCRIPT_END
  let dataStart: Buffer | undefined
  let binaryStart: Buffer | undefined

  function waitForReadableOrEnd(): Promise<void> {
    if (
      output.destroyed ||
      dataStream.destroyed ||
      dataStream.readableLength > 0 ||
      dataStream.readableEnded
    ) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      function cleanup() {
        dataStream.removeListener('readable', onDone)
        dataStream.removeListener('end', onDone)
        dataStream.removeListener('close', onDone)
        dataStream.removeListener('error', onError)
        output.removeListener('close', onDone)
      }
      function onDone() {
        cleanup()
        resolve()
      }
      function onError(err: Error) {
        cleanup()
        reject(err)
      }
      dataStream.on('readable', onDone)
      dataStream.on('end', onDone)
      dataStream.on('close', onDone)
      dataStream.on('error', onError)
      output.once('close', onDone)
    })
  }

  // Normalize Promise-based runtimePrefetch immediately so an early rejection
  // while `dataStream` is still open never triggers an unhandledRejection.
  let normalizedRuntimePrefetch: InlineRuntimePrefetch | undefined =
    runtimePrefetch
  let cancelDeferredRuntimePrefetch: (() => void) | undefined
  if (
    runtimePrefetch !== undefined &&
    !(runtimePrefetch instanceof ReadableStream)
  ) {
    if (runtimePrefetch instanceof Promise) {
      normalizedRuntimePrefetch = runtimePrefetch.catch(() => null)
    } else {
      cancelDeferredRuntimePrefetch = runtimePrefetch.cancel
      normalizedRuntimePrefetch = {
        promise: runtimePrefetch.promise.catch(() => null),
        cancel: runtimePrefetch.cancel,
      }
    }
  }

  let runtimePrefetchTask: Promise<void> | undefined
  const ensureRuntimePrefetchStarted = () => {
    if (
      normalizedRuntimePrefetch !== undefined &&
      runtimePrefetchTask === undefined
    ) {
      runtimePrefetchTask = pullRuntimePrefetchData(
        normalizedRuntimePrefetch,
        output,
        start,
        quote,
        end,
        externalBrowserRuntime
      )
    }
  }

  const cancelRuntimePrefetchIfNeeded = () => {
    if (cancelDeferredRuntimePrefetch) {
      cancelDeferredRuntimePrefetch()
    } else if (
      normalizedRuntimePrefetch instanceof ReadableStream &&
      runtimePrefetchTask === undefined
    ) {
      void normalizedRuntimePrefetch.cancel().catch(() => {})
    }
  }

  const destroyDataStreamIfNeeded = () => {
    if (!dataStream.destroyed && !dataStream.readableEnded) {
      dataStream.destroy()
    }
  }

  const onOutputClose = () => {
    if (!output.writableEnded) {
      destroyDataStreamIfNeeded()
      cancelRuntimePrefetchIfNeeded()
    }
  }
  output.once('close', onOutputClose)

  try {
    while (!output.destroyed) {
      const first: string | Uint8Array | null = dataStream.read()
      if (first !== null) {
        if (
          !dataStream.readableObjectMode ||
          (dataStream.readableLength === 0 && typeof first !== 'string')
        ) {
          const bytes = first as Uint8Array
          if (isUtf8(bytes)) {
            dataStart ??= Buffer.from(
              `${start}${INLINE_FLIGHT_PAYLOAD_DATA},${quote}`
            )
            output.push(
              escapeInlineFlightSingle(
                bytes,
                dataStart,
                end,
                externalBrowserRuntime
              )
            )
          } else {
            const base64 = Buffer.from(
              bytes.buffer,
              bytes.byteOffset,
              bytes.byteLength
            ).toString('base64')
            binaryStart ??= Buffer.from(
              `${start}${INLINE_FLIGHT_PAYLOAD_BINARY},${quote}`
            )
            // Base64 contains no JSON or HTML special characters.
            output.push(encodeInlineFlightData([base64], binaryStart, end))
          }
          continue
        }

        const items: Array<string | Uint8Array> = [first]
        while (dataStream.readableLength > 0) {
          items.push(dataStream.read())
        }

        const segments: Array<string | Uint8Array> = []
        let invalidUtf8 = false
        for (let i = 0; i < items.length; i++) {
          const item = items[i]
          if (typeof item === 'string') {
            let escaped = htmlEscapeJsonString(
              JSON.stringify(item).slice(1, -1)
            )
            if (externalBrowserRuntime) {
              escaped = htmlEscapeAttributeString(escaped)
            }
            segments.push(escaped)
          } else {
            const runStart = i
            let allValid = isUtf8(item)
            while (i + 1 < items.length && typeof items[i + 1] !== 'string') {
              i++
              if (allValid) {
                allValid = isUtf8(items[i] as Uint8Array)
              }
            }
            if (allValid) {
              for (let k = runStart; k <= i; k++) {
                segments.push(items[k] as Uint8Array)
              }
            } else if (runStart === i) {
              invalidUtf8 = true
              break
            } else {
              // A multibyte character may span adjacent byte chunks, so validate
              // the concatenated run as a whole.
              const joined = Buffer.concat(
                items.slice(runStart, i + 1) as Uint8Array[]
              )
              if (!isUtf8(joined)) {
                invalidUtf8 = true
                break
              }
              segments.push(joined)
            }
          }
        }

        if (invalidUtf8) {
          const merged = Buffer.concat(
            items.map((part) =>
              typeof part === 'string' ? Buffer.from(part) : part
            )
          )
          if (isUtf8(merged)) {
            dataStart ??= Buffer.from(
              `${start}${INLINE_FLIGHT_PAYLOAD_DATA},${quote}`
            )
            output.push(
              escapeInlineFlightSingle(
                merged,
                dataStart,
                end,
                externalBrowserRuntime
              )
            )
          } else {
            const base64 = merged.toString('base64')
            binaryStart ??= Buffer.from(
              `${start}${INLINE_FLIGHT_PAYLOAD_BINARY},${quote}`
            )
            output.push(encodeInlineFlightData([base64], binaryStart, end))
          }
        } else {
          dataStart ??= Buffer.from(
            `${start}${INLINE_FLIGHT_PAYLOAD_DATA},${quote}`
          )
          output.push(
            escapeInlineFlightSegments(
              segments,
              dataStart,
              end,
              externalBrowserRuntime
            )
          )
        }
        continue
      }

      if (dataStream.readableEnded) {
        break
      }
      if (dataStream.errored) {
        throw dataStream.errored
      }
      if (dataStream.destroyed) {
        if (!output.destroyed) {
          const err: NodeJS.ErrnoException = new Error('Premature close')
          err.code = 'ERR_STREAM_PREMATURE_CLOSE'
          throw err
        }
        break
      }

      // Main stream is idle waiting for async chunks: start pumping runtime
      // prefetch concurrently so it can flush without waiting for main EOF.
      ensureRuntimePrefetchStarted()
      await waitForReadableOrEnd()
    }

    if (output.destroyed) {
      if (!output.writableEnded) {
        destroyDataStreamIfNeeded()
        cancelRuntimePrefetchIfNeeded()
      }
    } else {
      ensureRuntimePrefetchStarted()
      if (runtimePrefetchTask !== undefined) {
        await runtimePrefetchTask
      }
      if (!output.destroyed) {
        output.end()
      } else if (!output.writableEnded) {
        destroyDataStreamIfNeeded()
        cancelRuntimePrefetchIfNeeded()
      }
    }
  } catch (err) {
    destroyDataStreamIfNeeded()
    cancelRuntimePrefetchIfNeeded()
    output.destroy(err as Error)
  } finally {
    output.removeListener('close', onOutputClose)
  }
}

function pushInlineRuntimePrefetchBytes(
  bytes: Buffer,
  output: PassThrough,
  start: string,
  quote: string,
  end: Buffer,
  externalBrowserRuntime: boolean,
  starts: { text?: Buffer; binary?: Buffer }
): void {
  if (bytes.byteLength === 0) {
    return
  }
  if (isUtf8(bytes)) {
    let fragment = htmlEscapeJsonString(
      JSON.stringify(bytes.toString('utf8')).slice(1, -1)
    )
    if (externalBrowserRuntime) {
      fragment = htmlEscapeAttributeString(fragment)
    }
    starts.text ??= Buffer.from(
      `${start}${INLINE_FLIGHT_PAYLOAD_RUNTIME_PREFETCH},${INLINE_FLIGHT_PAYLOAD_DATA},${quote}`
    )
    output.push(encodeInlineFlightData([fragment], starts.text, end))
  } else {
    const base64 = bytes.toString('base64')
    starts.binary ??= Buffer.from(
      `${start}${INLINE_FLIGHT_PAYLOAD_RUNTIME_PREFETCH},${INLINE_FLIGHT_PAYLOAD_BINARY},${quote}`
    )
    output.push(encodeInlineFlightData([base64], starts.binary, end))
  }
}

async function pullRuntimePrefetchData(
  runtimePrefetch: InlineRuntimePrefetch,
  output: PassThrough,
  start: string,
  quote: string,
  end: Buffer,
  externalBrowserRuntime: boolean
): Promise<void> {
  const closeSuffix = externalBrowserRuntime ? ']"></template>' : '])</script>'

  if (!(runtimePrefetch instanceof ReadableStream)) {
    const runtimePrefetchPromise =
      runtimePrefetch instanceof Promise
        ? runtimePrefetch
        : runtimePrefetch.promise
    if (output.destroyed) {
      return
    }
    let result: InlineRuntimePrefetchResult = null
    try {
      result = await runtimePrefetchPromise
    } catch {
      // Runtime prefetch failures are non-fatal for initial HTML hydration.
    }
    if (output.destroyed) {
      return
    }
    if (result === 'shell') {
      output.push(
        Buffer.from(
          `${start}${INLINE_FLIGHT_PAYLOAD_RUNTIME_PREFETCH},2${closeSuffix}`
        )
      )
      return
    }
    if (result !== null && result.length > 0) {
      const starts: { text?: Buffer; binary?: Buffer } = {}
      if (result.length === 1) {
        pushInlineRuntimePrefetchBytes(
          Buffer.from(
            result[0].buffer,
            result[0].byteOffset,
            result[0].byteLength
          ),
          output,
          start,
          quote,
          end,
          externalBrowserRuntime,
          starts
        )
      } else {
        const combined = Buffer.concat(result)
        if (isUtf8(combined)) {
          pushInlineRuntimePrefetchBytes(
            combined,
            output,
            start,
            quote,
            end,
            externalBrowserRuntime,
            starts
          )
        } else {
          // Mixed UTF-8 and binary chunks: coalesce adjacent UTF-8 runs while
          // keeping binary chunks isolated so a small binary row doesn't force
          // base64 encoding across the entire payload.
          let utf8Run: Array<Buffer> = []
          const flushUtf8Run = () => {
            if (utf8Run.length === 0) return
            const merged =
              utf8Run.length === 1 ? utf8Run[0] : Buffer.concat(utf8Run)
            utf8Run = []
            pushInlineRuntimePrefetchBytes(
              merged,
              output,
              start,
              quote,
              end,
              externalBrowserRuntime,
              starts
            )
          }
          for (let i = 0; i < result.length; i++) {
            const chunk = result[i]
            if (chunk.byteLength === 0) continue
            const buf = Buffer.from(
              chunk.buffer,
              chunk.byteOffset,
              chunk.byteLength
            )
            if (isUtf8(buf)) {
              utf8Run.push(buf)
            } else {
              flushUtf8Run()
              pushInlineRuntimePrefetchBytes(
                buf,
                output,
                start,
                quote,
                end,
                externalBrowserRuntime,
                starts
              )
            }
          }
          flushUtf8Run()
        }
      }
    }
    output.push(
      Buffer.from(
        `${start}${INLINE_FLIGHT_PAYLOAD_RUNTIME_PREFETCH},0${closeSuffix}`
      )
    )
    return
  }

  if (output.destroyed) {
    void runtimePrefetch.cancel().catch(() => {})
    return
  }

  const starts: { text?: Buffer; binary?: Buffer } = {}
  const reader = runtimePrefetch.getReader()
  const onOutputClose = () => {
    void reader.cancel().catch(() => {})
  }
  output.once('close', onOutputClose)
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      if (output.destroyed) {
        void reader.cancel().catch(() => {})
        return
      }
      if (value.byteLength === 0) {
        continue
      }
      const bytes = Buffer.from(
        value.buffer,
        value.byteOffset,
        value.byteLength
      )
      pushInlineRuntimePrefetchBytes(
        bytes,
        output,
        start,
        quote,
        end,
        externalBrowserRuntime,
        starts
      )
    }
  } catch {
    // Runtime prefetch failures are non-fatal for initial HTML hydration:
    // close the client runtime prefetch stream so the page still completes.
  } finally {
    output.removeListener('close', onOutputClose)
    reader.releaseLock()
  }

  if (!output.destroyed) {
    output.push(
      Buffer.from(
        `${start}${INLINE_FLIGHT_PAYLOAD_RUNTIME_PREFETCH},0${closeSuffix}`
      )
    )
  }
}

export function createPendingStream(): AnyStream {
  return new PassThrough()
}

export function createDocumentClosingStream(): AnyStream {
  const webStream = webCreateDocumentClosingStream()
  return webToReadable(webStream)
}

export function createOnHeadersCallback(
  appendHeader: (key: string, value: string) => void
): NonNullable<PrerenderOptions['onHeaders']> {
  return (headers: Headers) => {
    headers.forEach((value, key) => {
      appendHeader(key, value)
    })
  }
}

export function pipeRuntimePrefetchTransform(
  stream: AnyStream,
  sentinel: number,
  isPartial: boolean,
  staleTime: number
): AnyStream {
  const webStream = nodeReadableToWebReadableStream(stream)
  const transformed = webStream.pipeThrough(
    createRuntimePrefetchTransformStream(sentinel, isPartial, staleTime)
  )
  return webToReadable(transformed)
}

// ---------------------------------------------------------------------------
// Re-exports (no stream involvement, identical to web)
// ---------------------------------------------------------------------------

export async function processPrelude(unprocessedPrelude: AnyStream) {
  const [prelude, peek] =
    nodeReadableToWebReadableStream(unprocessedPrelude).tee()

  const reader = peek.getReader()
  const firstResult = await reader.read()
  reader.cancel()

  return {
    prelude: webToReadable(prelude) as AnyStream,
    preludeIsEmpty: firstResult.done === true,
  }
}

export function getServerPrerender(ComponentMod: {
  prerender: (...args: any[]) => Promise<any>
}): (...args: any[]) => any {
  return ComponentMod.prerender
}

export const getClientPrerender: typeof import('react-dom/static').prerender =
  prerender

// Node counterpart of the web `teeStream`. Like the web version it assumes the
// stream type matching its build — here a Node `Readable` — and fans out
// through `ReplayableNodeStream`. Need three or more consumers from one source?
// Use `ReplayableNodeStream` directly (N-1 `createReplayStream()` calls + final
// `consume()`) to avoid nesting tees.
export function teeStream(stream: AnyStream): [AnyStream, AnyStream] {
  const replayable = new ReplayableNodeStream(stream as Readable)
  return [replayable.createReplayStream(), replayable.consume()]
}
