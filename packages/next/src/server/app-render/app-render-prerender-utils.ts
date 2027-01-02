import type { Readable } from 'node:stream'
import { InvariantError } from '../../shared/lib/invariant-error'
import {
  encodeTextChunk,
  nodeToWebByteStream,
} from '../stream-utils/node-web-streams-helper'

export type AnyStream = ReadableStream<Uint8Array> | Readable

function isWebStream(stream: AnyStream): stream is ReadableStream<Uint8Array> {
  return typeof (stream as ReadableStream).tee === 'function'
}

// React's RSC prerender function will emit an incomplete flight stream when using `prerender`. If the connection
// closes then whatever hanging chunks exist will be errored. This is because prerender (an experimental feature)
// has not yet implemented a concept of resume. For now we will simulate a paused connection by wrapping the stream
// in one that doesn't close even when the underlying is complete.
export class ReactServerResult {
  private _stream: null | AnyStream
  private _replayable: ReplayableNodeStream | null

  constructor(stream: AnyStream) {
    if (process.env.__NEXT_USE_NODE_STREAMS && !isWebStream(stream)) {
      this._stream = null
      this._replayable = new ReplayableNodeStream(stream as Readable)
    } else {
      this._stream = stream
      this._replayable = null
    }
  }

  tee(): AnyStream {
    if (this._replayable) {
      return this._replayable.createReplayStream()
    }

    if (this._stream === null) {
      throw new Error(
        'Cannot tee a ReactServerResult that has already been consumed'
      )
    }
    if (isWebStream(this._stream)) {
      const tee = this._stream.tee()
      this._stream = tee[0]
      return tee[1]
    }

    if (process.env.NEXT_RUNTIME === 'edge') {
      throw new InvariantError(
        'Node.js Readable cannot be teed in the edge runtime'
      )
    } else {
      let Readable: typeof import('node:stream').Readable
      if (process.env.TURBOPACK) {
        Readable = (require('node:stream') as typeof import('node:stream'))
          .Readable
      } else {
        Readable = (
          __non_webpack_require__('node:stream') as typeof import('node:stream')
        ).Readable
      }
      const webStream = nodeToWebByteStream(this._stream)
      const tee = webStream.tee()
      this._stream = Readable.fromWeb(
        tee[0] as import('stream/web').ReadableStream
      )
      return Readable.fromWeb(tee[1] as import('stream/web').ReadableStream)
    }
  }

  consume(): AnyStream {
    if (this._replayable) {
      const stream = this._replayable.consume()
      this._replayable = null
      return stream
    }

    if (this._stream === null) {
      throw new Error(
        'Cannot consume a ReactServerResult that has already been consumed'
      )
    }
    const stream = this._stream
    this._stream = null
    return stream
  }
}

function getNodeReadable(
  edgeErrorMessage: string
): typeof import('node:stream').Readable {
  if (process.env.NEXT_RUNTIME === 'edge') {
    throw new InvariantError(edgeErrorMessage)
  } else {
    if (
      process.env.__NEXT_BUNDLER === 'Webpack' ||
      process.env.__NEXT_BUNDLER === 'Rspack'
    ) {
      return (
        __non_webpack_require__('node:stream') as typeof import('node:stream')
      ).Readable
    } else {
      return (require('node:stream') as typeof import('node:stream')).Readable
    }
  }
}

/**
 * Immediately drains a Node.js Readable into a single output Readable so
 * upstream Transform highWaterMark backpressure cannot stall staged flushing
 * before a downstream consumer begins reading. Unlike ReplayableNodeStream,
 * chunks are forwarded directly without retaining a replay buffer, and the
 * upstream source reference is cleared as soon as the source finishes.
 */
export function createDrainingNodeStream(source: Readable): Readable {
  const ReadableCtor = getNodeReadable(
    'Node.js Readable cannot be drained in the edge runtime'
  )

  let sourceRef: Readable | null = source
  let sourceError: Error | null = null

  const output = new ReadableCtor({
    objectMode: source.readableObjectMode,
    read() {
      if (sourceError !== null && this.listenerCount('error') > 0) {
        const err = sourceError
        sourceError = null
        this.destroy(err)
      }
    },
    destroy(err, callback) {
      sourceError = null
      const s = sourceRef
      sourceRef = null
      if (s !== null && !s.destroyed && !s.readableEnded) {
        s.destroy()
      }
      callback(err)
    },
  })

  source.on('data', (chunk: string | Uint8Array) => {
    if (!output.destroyed) {
      output.push(chunk)
    }
  })

  source.on('end', () => {
    sourceRef = null
    if (!output.destroyed) {
      output.push(null)
    }
  })

  function onSourceError(err: Error) {
    sourceRef = null
    if (output.destroyed) {
      return
    }
    if (output.listenerCount('error') > 0) {
      output.destroy(err)
    } else {
      sourceError = err
      const onNewListener = (event: string | symbol) => {
        if (event === 'error' && sourceError !== null) {
          output.off('newListener', onNewListener)
          const pendingErr = sourceError
          sourceError = null
          process.nextTick(() => {
            if (!output.destroyed) {
              output.destroy(pendingErr)
            }
          })
        }
      }
      output.on('newListener', onNewListener)
    }
  }

  source.on('error', onSourceError)
  source.on('close', () => {
    // End, error, and downstream cancellation already clear sourceRef.
    if (sourceRef !== null) {
      onSourceError(
        Object.assign(new Error('Premature close'), {
          code: 'ERR_STREAM_PREMATURE_CLOSE',
        })
      )
    }
  })

  return output
}

type ReplayableStreamSubscriber = {
  onChunk: (chunk: string | Uint8Array) => void
  onEnd: () => void
  onError: (err: Error) => void
}

/**
 * Buffers byte or string chunks from a Node.js Readable stream and allows creating new
 * Readable streams that replay the buffered chunks plus any subsequent chunks
 * from the source. Multiple replay streams can be created independently.
 */
export class ReplayableNodeStream {
  private _chunks: Array<string | Uint8Array> | null
  private _done: boolean
  private _error: Error | null
  private _subscribers: Set<ReplayableStreamSubscriber>
  private _objectMode: boolean

  constructor(stream: Readable) {
    this._chunks = []
    this._done = false
    this._error = null
    this._subscribers = new Set()
    this._objectMode = stream.readableObjectMode

    stream.on('data', (chunk: string | Uint8Array) => {
      if (this._chunks !== null) {
        this._chunks.push(chunk)
      }
      for (const sub of this._subscribers) {
        sub.onChunk(chunk)
      }
    })

    stream.on('end', () => {
      this._done = true
      for (const sub of this._subscribers) {
        sub.onEnd()
      }
      this._subscribers.clear()
    })

    const emitSourceError = (err: Error) => {
      if (this._done || this._error !== null) return
      this._error = err
      if (this._chunks !== null) {
        this._chunks.length = 0
      }
      for (const sub of this._subscribers) {
        sub.onError(err)
      }
      this._subscribers.clear()
    }

    stream.on('error', emitSourceError)
    stream.on('close', () => {
      if (!this._done && this._error === null) {
        emitSourceError(
          Object.assign(new Error('Premature close'), {
            code: 'ERR_STREAM_PREMATURE_CLOSE',
          })
        )
      }
    })
  }

  /**
   * Creates a new Node.js Readable stream that first emits all buffered chunks,
   * then forwards any new chunks from the source as they arrive.
   *
   * Buffered chunks are delivered via _read() (pull-based) rather than pushed
   * eagerly. This is critical because createReplayStream() is called outside
   * of AsyncLocalStorage context, and eagerly pushing chunks triggers internal
   * Node.js stream scheduling (process.nextTick for maybeReadMore) that
   * captures the empty ALS context. By deferring to _read(), chunks are only
   * delivered when the consumer reads, which happens inside the correct ALS
   * scope (e.g. during Fizz's performWork).
   */
  createReplayStream(): Readable {
    return this._createReplayStream(false)
  }

  /**
   * Creates a final Node.js Readable replay stream and disposes this
   * ReplayableNodeStream in one step, taking ownership of the buffered chunks
   * array without copying it.
   */
  consume(): Readable {
    return this._createReplayStream(true)
  }

  private _createReplayStream(dispose: boolean): Readable {
    if (this._chunks === null) {
      throw new InvariantError(
        'Cannot create a replay stream after the ReplayableNodeStream has been disposed.'
      )
    }

    const ReadableCtor = getNodeReadable(
      'Node.js Readable cannot be teed in the edge runtime'
    )

    const isDone = this._done
    const sourceError = this._error

    let bufferedChunks: Array<string | Uint8Array> | null
    if (sourceError) {
      bufferedChunks = null
      if (dispose) {
        this._chunks = null
      }
    } else if (dispose) {
      bufferedChunks = this._chunks.length > 0 ? this._chunks : null
      this._chunks = null
    } else if (isDone) {
      // Source has already ended so `_chunks` will never be mutated again;
      // sharing it read-only avoids copying while still releasing this
      // stream's reference once drained.
      bufferedChunks = this._chunks.length > 0 ? this._chunks : null
    } else {
      bufferedChunks = this._chunks.length > 0 ? this._chunks.slice() : null
    }

    let bufferDrained = false
    let liveDone = false
    let pendingError: Error | null = null
    const subscribers = this._subscribers
    let subscriber: ReplayableStreamSubscriber | null = null

    const destroyWithDeferredError = (target: Readable, err: Error) => {
      if (target.destroyed) return
      if (target.listenerCount('error') > 0) {
        target.destroy(err)
        return
      }
      pendingError = err
      const onNewListener = (event: string | symbol) => {
        if (event === 'error' && pendingError !== null) {
          target.off('newListener', onNewListener)
          const deferred = pendingError
          pendingError = null
          process.nextTick(() => {
            if (!target.destroyed) {
              target.destroy(deferred)
            }
          })
        }
      }
      target.on('newListener', onNewListener)
    }

    const stream = new ReadableCtor({
      // Replay the source representation, including the original boundaries
      // that the Node Flight reader uses to frame text rows.
      objectMode: this._objectMode,
      read() {
        if (pendingError !== null && this.listenerCount('error') > 0) {
          const deferred = pendingError
          pendingError = null
          this.destroy(deferred)
          return
        }
        if (!bufferDrained) {
          while (bufferedChunks !== null) {
            const chunks = bufferedChunks
            bufferedChunks = null
            for (let i = 0; i < chunks.length; i++) {
              if (this.destroyed) {
                bufferedChunks = null
                return
              }
              this.push(chunks[i])
            }
          }
          bufferDrained = true
          if (isDone || liveDone) {
            this.push(null)
          }
        }
      },
      destroy(err, callback) {
        pendingError = null
        bufferedChunks = null
        bufferDrained = true
        if (subscriber !== null) {
          subscribers.delete(subscriber)
          subscriber = null
        }
        callback(err)
      },
    })

    if (sourceError) {
      destroyWithDeferredError(stream, sourceError)
      return stream
    }

    if (isDone) {
      return stream
    }

    subscriber = {
      onChunk: (chunk) => {
        if (!bufferDrained && bufferedChunks !== null) {
          bufferedChunks.push(chunk)
        } else {
          bufferDrained = true
          stream.push(chunk)
        }
      },
      onEnd: () => {
        if (!bufferDrained && bufferedChunks !== null) {
          liveDone = true
        } else {
          bufferDrained = true
          stream.push(null)
        }
      },
      onError: (err) => {
        destroyWithDeferredError(stream, err)
      },
    }
    subscribers.add(subscriber)

    stream.on('close', () => {
      if (subscriber !== null) {
        subscribers.delete(subscriber)
        subscriber = null
      }
      bufferedChunks = null
    })

    return stream
  }

  /**
   * Clears the buffered chunks so no further chunks are retained. Existing
   * replay streams remain subscribed until the source ends or they close.
   * After calling this, no new replay streams can be created.
   */
  dispose(): void {
    this._chunks = null
  }
}

export type ReactServerPrerenderResolveToType = {
  prelude: ReadableStream<Uint8Array>
}

export async function createReactServerPrerenderResult(
  underlying: Promise<ReactServerPrerenderResolveToType>
): Promise<ReactServerPrerenderResult> {
  const chunks: Array<Uint8Array> = []
  const { prelude } = await underlying
  const reader = prelude.getReader()
  while (true) {
    const { done, value } = await reader.read()
    if (done) {
      return new ReactServerPrerenderResult(chunks)
    } else {
      chunks.push(value)
    }
  }
}

export async function createReactServerPrerenderResultFromRender(
  underlying: AnyStream
): Promise<ReactServerPrerenderResult> {
  const chunks: Array<Uint8Array> = []

  if (isWebStream(underlying)) {
    const reader = underlying.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        break
      } else {
        chunks.push(value)
      }
    }
  } else {
    for await (const chunk of underlying) {
      chunks.push(encodeTextChunk(chunk))
    }
  }

  return new ReactServerPrerenderResult(chunks)
}
export class ReactServerPrerenderResult {
  private _chunks: null | Array<Uint8Array>

  private assertChunks(expression: string): Array<Uint8Array> {
    if (this._chunks === null) {
      throw new InvariantError(
        `Cannot \`${expression}\` on a ReactServerPrerenderResult that has already been consumed.`
      )
    }
    return this._chunks
  }

  private consumeChunks(expression: string): Array<Uint8Array> {
    const chunks = this.assertChunks(expression)
    this.consume()
    return chunks
  }

  consume(): void {
    this._chunks = null
  }

  constructor(chunks: Array<Uint8Array>) {
    this._chunks = chunks
  }

  asChunks(): Array<Uint8Array> {
    const chunks = this.assertChunks('asChunks()')
    return chunks
  }

  asUnclosingStream(): ReadableStream<Uint8Array> {
    const chunks = this.assertChunks('asUnclosingStream()')
    return createUnclosingStream(chunks)
  }

  consumeAsUnclosingStream(): ReadableStream<Uint8Array> {
    const chunks = this.consumeChunks('consumeAsUnclosingStream()')
    return createUnclosingStream(chunks)
  }

  asStream(): ReadableStream<Uint8Array> {
    const chunks = this.assertChunks('asStream()')
    return createClosingStream(chunks)
  }

  consumeAsStream(batchBytes?: number): ReadableStream<Uint8Array> {
    const chunks = this.consumeChunks('consumeAsStream()')
    return createClosingStream(chunks, batchBytes)
  }
}

function createUnclosingStream(
  chunks: Array<Uint8Array>
): ReadableStream<Uint8Array> {
  let i = 0
  return new ReadableStream({
    async pull(controller) {
      if (i < chunks.length) {
        controller.enqueue(chunks[i++])
      }
      // we intentionally keep the stream open. The consumer will clear
      // out chunks once finished and the remaining memory will be GC'd
      // when this object goes out of scope
    },
  })
}

function createClosingStream(
  chunks: Array<Uint8Array>,
  batchBytes = 0
): ReadableStream<Uint8Array> {
  let i = 0
  return new ReadableStream({
    async pull(controller) {
      if (i === chunks.length) {
        controller.close()
        return
      }

      const first = i++
      let byteLength = chunks[first].byteLength
      while (
        batchBytes > 0 &&
        i < chunks.length &&
        byteLength + chunks[i].byteLength <= batchBytes
      ) {
        byteLength += chunks[i++].byteLength
      }
      if (i === first + 1) {
        controller.enqueue(chunks[first])
        return
      }

      const batch = new Uint8Array(byteLength)
      let offset = 0
      for (let j = first; j < i; j++) {
        const chunk = chunks[j]
        batch.set(chunk, offset)
        offset += chunk.byteLength
      }
      controller.enqueue(batch)
    },
  })
}

export async function processPrelude(
  unprocessedPrelude: ReadableStream<Uint8Array>
) {
  const [prelude, peek] = unprocessedPrelude.tee()

  const reader = peek.getReader()
  const firstResult = await reader.read()
  reader.cancel()

  const preludeIsEmpty = firstResult.done === true

  return { prelude, preludeIsEmpty }
}
