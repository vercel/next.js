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

  async function startPulling(target: Transform) {
    if (delayDataUntilFirstHtmlChunk) {
      // Buffer the inlined data stream until we've left the current Task so
      // it's inserted after flushing the shell.
      await atLeastOneTask()
    }

    try {
      const iterator = dataStream[Symbol.asyncIterator]()
      while (true) {
        const { done, value } = await iterator.next()
        if (done) {
          donePulling = true
          return
        }

        // Prioritize HTML over RSC data: the SSR render produces HTML from
        // the same RSC stream, so yield a task to let HTML flush first.
        if (!delayDataUntilFirstHtmlChunk && !htmlStreamFinished) {
          await atLeastOneTask()
        }
        target.push(value)
      }
    } catch (err) {
      target.destroy(err as Error)
    }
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
  insert: () => Promise<string>
): Transform {
  let inserted = false
  let hasBytes = false

  return new Transform({
    async transform(chunk, _encoding, callback) {
      hasBytes = true

      try {
        const insertion = await insert()
        if (inserted) {
          if (insertion) {
            this.push(Buffer.from(insertion))
          }
          this.push(chunk)
        } else {
          const index = indexOfUint8Array(chunk, ENCODED_TAGS.CLOSED.HEAD)
          if (index !== -1) {
            if (insertion) {
              const encodedInsertion = Buffer.from(insertion)
              const merged = Buffer.allocUnsafe(
                chunk.length + encodedInsertion.length
              )
              merged.set(chunk.slice(0, index))
              merged.set(encodedInsertion, index)
              merged.set(chunk.slice(index), index + encodedInsertion.length)
              this.push(merged)
            } else {
              this.push(chunk)
            }
            inserted = true
          } else {
            if (insertion) {
              this.push(Buffer.from(insertion))
            }
            this.push(chunk)
            inserted = true
          }
        }
        callback()
      } catch (err) {
        callback(err as Error)
      }
    },
    async flush(callback) {
      try {
        if (hasBytes) {
          const insertion = await insert()
          if (insertion) {
            this.push(Buffer.from(insertion))
          }
        }
        callback()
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

function createMetadataTransform(
  insert: () => Promise<string> | string
): Transform {
  let chunkIndex = -1
  let isMarkRemoved = false

  return new Transform({
    async transform(chunk, _encoding, callback) {
      let iconMarkIndex = -1
      let closedHeadIndex = -1
      chunkIndex++

      if (isMarkRemoved) {
        this.push(chunk)
        callback()
        return
      }

      try {
        let iconMarkLength = 0
        iconMarkIndex = indexOfUint8Array(chunk, ENCODED_TAGS.META.ICON_MARK)
        if (iconMarkIndex === -1) {
          this.push(chunk)
          callback()
          return
        }

        iconMarkLength = ENCODED_TAGS.META.ICON_MARK.length
        if (chunk[iconMarkIndex + iconMarkLength] === 47) {
          iconMarkLength += 2
        } else {
          iconMarkLength++
        }

        if (chunkIndex === 0) {
          closedHeadIndex = indexOfUint8Array(chunk, ENCODED_TAGS.CLOSED.HEAD)
          if (iconMarkIndex < closedHeadIndex) {
            const replaced = Buffer.allocUnsafe(chunk.length - iconMarkLength)
            replaced.set(chunk.subarray(0, iconMarkIndex))
            replaced.set(
              chunk.subarray(iconMarkIndex + iconMarkLength),
              iconMarkIndex
            )
            chunk = replaced
          } else {
            const insertion = await insert()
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
            chunk = replaced
          }
          isMarkRemoved = true
        } else {
          const insertion = await insert()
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
          chunk = replaced
          isMarkRemoved = true
        }
        this.push(chunk)
        callback()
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

        const before = chunk.slice(0, index)
        this.push(before)

        if (chunk.length > ENCODED_TAGS.CLOSED.BODY_AND_HTML.length + index) {
          const after = chunk.slice(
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

  // Pipe the render stream through Node.js Transforms:
  // 1. Buffer – coalesces chunks written in the same microtask into one Uint8Array
  // 2. Flight data injection – interleaves RSC data chunks with the HTML stream
  // 3. Head insertion – inserts server-generated HTML before </head>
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
  if (inlinedDataStream) {
    const flightInjection = createFlightDataInjectionTransform(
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

  const buffered = createNodeBufferedTransformStream()
  webToReadable(renderStream).pipe(buffered)

  let source: Readable = buffered

  if (deploymentId) {
    const dplId = createHtmlDataDplIdTransform(deploymentId)
    source.pipe(dplId)
    source = dplId
  }

  const headInsertion = createHeadInsertionTransform(getServerInsertedHTML)
  source.pipe(headInsertion)
  source = headInsertion

  const metadata = createMetadataTransform(getServerInsertedMetadata)
  source.pipe(metadata)
  source = metadata

  const flightInjection = createFlightDataInjectionTransform(
    webToReadable(inlinedDataStream),
    delayDataUntilFirstHtmlChunk
  )
  source.pipe(flightInjection)
  source = flightInjection

  const moveSuffix = createMoveSuffixTransform()
  source.pipe(moveSuffix)
  source = moveSuffix

  return source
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

  function pipeNext() {
    if (i >= streams.length) {
      out.end()
      return
    }
    const current = webToReadable(streams[i++])
    current.pipe(out, { end: false })
    current.on('end', pipeNext)
    current.on('error', (err) => out.destroy(err))
  }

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

// Reads every chunk currently buffered so one script covers all of them.
// Returns escaped JSON fragments for a batch of text, the raw bytes when any
// byte run is not valid UTF-8, or null when nothing is buffered.
function readInlineFlightData(stream: Readable): string[] | Buffer | null {
  const first: string | Uint8Array | null = stream.read()
  if (first === null || !stream.readableObjectMode) {
    return first as Buffer | null
  }

  const chunks = [first]
  while (stream.readableLength > 0) {
    chunks.push(stream.read())
  }

  // JSON and HTML escaping act per code unit, so escaping each well-formed
  // fragment on its own equals escaping their concatenation.
  const fragments: string[] = []
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]
    let text: string
    if (typeof chunk === 'string') {
      text = chunk
    } else {
      const start = i
      while (i + 1 < chunks.length && typeof chunks[i + 1] !== 'string') {
        i++
      }
      const bytes =
        start === i
          ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
          : Buffer.concat(chunks.slice(start, i + 1) as Uint8Array[])
      // A multibyte character may span adjacent byte chunks, so validate the
      // run as a whole.
      if (!isUtf8(bytes)) {
        return Buffer.concat(
          chunks.map((part) =>
            typeof part === 'string' ? Buffer.from(part) : part
          )
        )
      }
      text = bytes.toString('utf8')
    }
    fragments.push(htmlEscapeJsonString(JSON.stringify(text).slice(1, -1)))
  }
  return fragments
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
      dataStream.readableLength > 0 ||
      dataStream.readableEnded
    ) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      function cleanup() {
        dataStream.removeListener('readable', onDone)
        dataStream.removeListener('end', onDone)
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

  const onOutputClose =
    normalizedRuntimePrefetch !== undefined
      ? () => {
          if (!output.writableEnded) {
            cancelRuntimePrefetchIfNeeded()
          }
        }
      : undefined
  if (onOutputClose) {
    output.once('close', onOutputClose)
  }

  try {
    while (!output.destroyed) {
      const chunk = readInlineFlightData(dataStream)
      if (chunk !== null) {
        let fragments: string[]
        if (Array.isArray(chunk)) {
          fragments = chunk
        } else if (isUtf8(chunk)) {
          fragments = [
            htmlEscapeJsonString(
              JSON.stringify(chunk.toString('utf8')).slice(1, -1)
            ),
          ]
        } else {
          const base64 = Buffer.from(
            chunk.buffer,
            chunk.byteOffset,
            chunk.byteLength
          ).toString('base64')
          binaryStart ??= Buffer.from(
            `${start}${INLINE_FLIGHT_PAYLOAD_BINARY},${quote}`
          )
          // Base64 contains no JSON or HTML special characters.
          output.push(encodeInlineFlightData([base64], binaryStart, end))
          continue
        }
        dataStart ??= Buffer.from(
          `${start}${INLINE_FLIGHT_PAYLOAD_DATA},${quote}`
        )
        if (externalBrowserRuntime) {
          fragments = fragments.map(htmlEscapeAttributeString)
        }
        output.push(encodeInlineFlightData(fragments, dataStart, end))
        continue
      }

      if (dataStream.readableEnded) {
        break
      }

      // Main stream is idle waiting for async chunks: start pumping runtime
      // prefetch concurrently so it can flush without waiting for main EOF.
      ensureRuntimePrefetchStarted()
      await waitForReadableOrEnd()
    }

    if (output.destroyed) {
      if (!output.writableEnded) {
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
        cancelRuntimePrefetchIfNeeded()
      }
    }
  } catch (err) {
    cancelRuntimePrefetchIfNeeded()
    output.destroy(err as Error)
  } finally {
    if (onOutputClose) {
      output.removeListener('close', onOutputClose)
    }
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
