import { PassThrough, Transform } from 'node:stream'
import {
  createDrainingNodeStream,
  ReactServerPrerenderResult,
  ReactServerResult,
  ReplayableNodeStream,
} from './app-render-prerender-utils'

describe('ReactServerPrerenderResult', () => {
  it('batches adjacent replay chunks within a byte limit without splitting larger chunks', async () => {
    const chunks = [
      Uint8Array.of(1),
      Uint8Array.of(2, 3),
      Uint8Array.of(4, 5, 6, 7),
      Uint8Array.of(8),
      Uint8Array.of(9, 10),
    ]
    const result = new ReactServerPrerenderResult(chunks)

    const original = result.asStream().getReader()
    for (const chunk of chunks) {
      expect((await original.read()).value).toBe(chunk)
    }
    expect((await original.read()).done).toBe(true)

    const batched = result.consumeAsStream(3).getReader()
    expect((await batched.read()).value).toEqual(Uint8Array.of(1, 2, 3))
    expect((await batched.read()).value).toBe(chunks[2])
    expect((await batched.read()).value).toEqual(Uint8Array.of(8, 9, 10))
    expect((await batched.read()).done).toBe(true)
  })
})

function collectBytes(
  stream: import('node:stream').Readable
): Promise<number[][]> {
  return new Promise((resolve, reject) => {
    const chunks: number[][] = []
    stream.on('data', (chunk: Buffer) => chunks.push(Array.from(chunk)))
    stream.on('end', () => resolve(chunks))
    stream.on('error', reject)
  })
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

describe('ReplayableNodeStream', () => {
  describe('construction and buffering', () => {
    it('buffers Uint8Array chunks from the source', async () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      source.write(new Uint8Array([1, 2, 3]))
      source.write(new Uint8Array([4, 5, 6]))

      const ended = new Promise<void>((r) => source.on('end', r))
      source.end()
      await ended

      const collected = await collectBytes(replayable.createReplayStream())
      expect(collected).toEqual([
        [1, 2, 3],
        [4, 5, 6],
      ])
    })

    it('converts Buffer chunks to Uint8Array before buffering', async () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      source.write(Buffer.from([10, 20, 30]))

      const ended = new Promise<void>((r) => source.on('end', r))
      source.end()
      await ended

      const collected = await collectBytes(replayable.createReplayStream())
      expect(collected).toEqual([[10, 20, 30]])
    })

    it('handles an immediately-ending empty stream', async () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      const ended = new Promise<void>((r) => source.on('end', r))
      source.end()
      await ended

      const collected = await collectBytes(replayable.createReplayStream())
      expect(collected).toEqual([])
    })
  })

  describe('createReplayStream – replay after source completes', () => {
    it('replays all buffered chunks and ends', async () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      source.write(new Uint8Array([1, 2]))
      source.write(new Uint8Array([3, 4]))
      source.write(new Uint8Array([5, 6]))

      const ended = new Promise<void>((r) => source.on('end', r))
      source.end()
      await ended

      const collected = await collectBytes(replayable.createReplayStream())
      expect(collected).toEqual([
        [1, 2],
        [3, 4],
        [5, 6],
      ])
    })

    it('returns chunks in original order', async () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      for (let i = 0; i < 10; i++) {
        source.write(new Uint8Array([i]))
      }

      const ended = new Promise<void>((r) => source.on('end', r))
      source.end()
      await ended

      const collected = await collectBytes(replayable.createReplayStream())
      const expected = Array.from({ length: 10 }, (_, i) => [i])
      expect(collected).toEqual(expected)
    })

    it('replay from empty finished source emits no data then ends', async () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      const ended = new Promise<void>((r) => source.on('end', r))
      source.end()
      await ended

      const collected = await collectBytes(replayable.createReplayStream())
      expect(collected).toEqual([])
    })
  })

  describe('createReplayStream – live source (still streaming)', () => {
    it('replays buffered chunks first then forwards new chunks', async () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      source.write(new Uint8Array([1, 2]))

      const replay = replayable.createReplayStream()
      const collectPromise = collectBytes(replay)

      // Let _read() fire and drain the buffer before pushing live data.
      await tick()

      source.write(new Uint8Array([3, 4]))
      source.end()

      const collected = await collectPromise
      expect(collected).toEqual([
        [1, 2],
        [3, 4],
      ])
    })

    it('onEnd from source closes the replay stream', async () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      const replay = replayable.createReplayStream()
      const replayEnded = new Promise<void>((r) => replay.on('end', r))
      replay.resume()

      source.end()
      await replayEnded
    })

    it('onError from source destroys the replay stream', async () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      const replay = replayable.createReplayStream()
      const errorPromise = new Promise<Error>((resolve) => {
        replay.on('error', resolve)
      })

      const testError = new Error('source failed')
      source.destroy(testError)

      const received = await errorPromise
      expect(received).toBe(testError)
    })
  })

  describe('createReplayStream – error before replay', () => {
    it('immediately destroys replay if source already errored', async () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      const testError = new Error('already broken')
      source.destroy(testError)
      await tick()

      const replay = replayable.createReplayStream()
      const errorPromise = new Promise<Error>((resolve) => {
        replay.on('error', resolve)
      })

      const received = await errorPromise
      expect(received).toBe(testError)
    })
  })

  describe('multiple independent replay streams', () => {
    it('each replay stream receives all buffered and live chunks', async () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      source.write(new Uint8Array([1]))
      source.write(new Uint8Array([2]))

      const replay1 = replayable.createReplayStream()
      const replay2 = replayable.createReplayStream()

      const collect1 = collectBytes(replay1)
      const collect2 = collectBytes(replay2)

      // Let _read() drain buffers before pushing live data.
      await tick()

      source.write(new Uint8Array([3]))
      source.end()

      const [collected1, collected2] = await Promise.all([collect1, collect2])

      expect(collected1).toEqual([[1], [2], [3]])
      expect(collected2).toEqual([[1], [2], [3]])
    })

    it('closing one replay stream does not affect the other', async () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      const replay1 = replayable.createReplayStream()
      const replay2 = replayable.createReplayStream()

      replay1.destroy()

      source.write(new Uint8Array([42]))
      source.end()

      const collected2 = await collectBytes(replay2)
      expect(collected2).toEqual([[42]])
    })
  })

  describe('subscriber cleanup', () => {
    it('removes subscriber when replay stream is closed', async () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      const replay = replayable.createReplayStream()

      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      const subscribers = (replayable as any)._subscribers as Set<unknown>
      expect(subscribers.size).toBe(1)

      const closed = new Promise<void>((r) => replay.on('close', r))
      replay.destroy()
      await closed

      expect(subscribers.size).toBe(0)
    })

    it('does not register a subscriber when source already ended', async () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      const ended = new Promise<void>((r) => source.on('end', r))
      source.end()
      await ended

      replayable.createReplayStream()

      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      const subscribers = (replayable as any)._subscribers as Set<unknown>
      expect(subscribers.size).toBe(0)
    })

    it('does not register a subscriber when source already errored', async () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      source.destroy(new Error('boom'))
      await tick()

      const replay = replayable.createReplayStream()
      replay.on('error', () => {})

      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      const subscribers = (replayable as any)._subscribers as Set<unknown>
      expect(subscribers.size).toBe(0)
    })
  })

  describe('data after dispose', () => {
    it('does not crash when source emits data after dispose', async () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      source.write(new Uint8Array([1]))
      replayable.dispose()

      // Source keeps emitting after dispose — should not throw.
      source.write(new Uint8Array([2]))
      source.end()
      await tick()
    })
  })

  describe('error after partial data', () => {
    it('replay gets error even when chunks were buffered before error', async () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      source.write(new Uint8Array([1, 2, 3]))

      const testError = new Error('mid-stream failure')
      source.destroy(testError)
      await tick()

      const replay = replayable.createReplayStream()
      const errorPromise = new Promise<Error>((resolve) => {
        replay.on('error', resolve)
      })

      const received = await errorPromise
      expect(received).toBe(testError)
    })
  })

  describe('multiple replays from completed source', () => {
    it('each independently replays the full buffer', async () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      source.write(new Uint8Array([10]))
      source.write(new Uint8Array([20]))

      const ended = new Promise<void>((r) => source.on('end', r))
      source.end()
      await ended

      const collected1 = await collectBytes(replayable.createReplayStream())
      const collected2 = await collectBytes(replayable.createReplayStream())
      const collected3 = await collectBytes(replayable.createReplayStream())

      expect(collected1).toEqual([[10], [20]])
      expect(collected2).toEqual([[10], [20]])
      expect(collected3).toEqual([[10], [20]])
    })
  })

  describe('dispose', () => {
    it('throws InvariantError when creating replay after dispose', () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      replayable.dispose()

      expect(() => replayable.createReplayStream()).toThrow(
        /Cannot create a replay stream after the ReplayableNodeStream has been disposed/
      )
    })

    it('clears buffer but keeps subscribers so streams can still end', () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      const replay = replayable.createReplayStream()

      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      expect((replayable as any)._chunks).not.toBeNull()
      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      expect((replayable as any)._subscribers.size).toBe(1)

      replayable.dispose()

      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      expect((replayable as any)._chunks).toBeNull()
      // Subscribers must NOT be cleared: the replay stream's onEnd subscriber
      // needs to remain active so the stream receives push(null) when the
      // source ends, otherwise the consumer never sees EOF.
      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      expect((replayable as any)._subscribers.size).toBe(1)

      replay.destroy()
    })

    it('replay stream still ends when source ends after dispose', async () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      source.write(new Uint8Array([1, 2]))

      const replay = replayable.createReplayStream()
      replayable.dispose()

      const collectPromise = collectBytes(replay)

      // Let _read() drain buffered chunks before pushing live data.
      await tick()

      // Source ends after dispose — the replay stream should still close
      source.write(new Uint8Array([3, 4]))
      source.end()

      const collected = await collectPromise
      expect(collected).toEqual([
        [1, 2],
        [3, 4],
      ])
    })

    it('clears buffered chunks when source errors', async () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      source.write(new Uint8Array([1, 2, 3]))
      const testError = new Error('stream error')
      source.destroy(testError)
      await tick()

      // eslint-disable-next-line @next/internal/no-as-any -- inspecting private buffer field in unit test
      expect((replayable as any)._chunks).toEqual([])

      const replay = replayable.createReplayStream()
      const errorPromise = new Promise<Error>((resolve) => {
        replay.on('error', resolve)
      })
      expect(await errorPromise).toBe(testError)
    })
  })

  describe('consume', () => {
    it('replays buffered and live chunks, disposes buffer, and avoids slicing', async () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      source.write(new Uint8Array([1, 2]))
      source.write(new Uint8Array([3, 4]))

      // eslint-disable-next-line @next/internal/no-as-any -- inspecting private buffer array in unit test
      const chunksRef = (replayable as any)._chunks as Array<Uint8Array>
      const sliceSpy = jest.spyOn(chunksRef, 'slice')

      const replay = replayable.consume()

      expect(sliceSpy).not.toHaveBeenCalled()
      // eslint-disable-next-line @next/internal/no-as-any -- inspecting private buffer field in unit test
      expect((replayable as any)._chunks).toBeNull()
      expect(() => replayable.createReplayStream()).toThrow(
        /Cannot create a replay stream after the ReplayableNodeStream has been disposed/
      )

      // Live chunks emitted before the consumer starts reading must preserve order.
      source.write(new Uint8Array([5, 6]))
      source.end()

      const collected = await collectBytes(replay)
      expect(collected).toEqual([
        [1, 2],
        [3, 4],
        [5, 6],
      ])
    })

    it('preserves chunk order when live chunks arrive before read() on a non-disposed replay', async () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      source.write(new Uint8Array([1]))
      source.write(new Uint8Array([2]))

      const replay1 = replayable.createReplayStream()
      const replay2 = replayable.consume()

      // Emit live data and end before either consumer starts reading.
      source.write(new Uint8Array([3]))
      source.end()

      const [collected1, collected2] = await Promise.all([
        collectBytes(replay1),
        collectBytes(replay2),
      ])

      expect(collected1).toEqual([[1], [2], [3]])
      expect(collected2).toEqual([[1], [2], [3]])
    })

    it('disposes when called after source already errored', async () => {
      const source = new PassThrough()
      const replayable = new ReplayableNodeStream(source)

      const testError = new Error('errored before consume')
      source.destroy(testError)
      await tick()

      const replay = replayable.consume()
      // eslint-disable-next-line @next/internal/no-as-any -- inspecting private buffer field in unit test
      expect((replayable as any)._chunks).toBeNull()

      const errorPromise = new Promise<Error>((resolve) => {
        replay.on('error', resolve)
      })
      expect(await errorPromise).toBe(testError)
    })
  })
})

describe('ReactServerResult', () => {
  const prevUseNodeStreams = process.env.__NEXT_USE_NODE_STREAMS

  beforeEach(() => {
    process.env.__NEXT_USE_NODE_STREAMS = '1'
  })

  afterEach(() => {
    if (prevUseNodeStreams === undefined) {
      delete process.env.__NEXT_USE_NODE_STREAMS
    } else {
      process.env.__NEXT_USE_NODE_STREAMS = prevUseNodeStreams
    }
  })

  it('tees and consumes Node streams while disposing internal replay buffer without slicing on consume', async () => {
    const source = new PassThrough()
    const result = new ReactServerResult(source)

    source.write(new Uint8Array([1, 2]))

    const teed = result.tee() as import('node:stream').Readable

    // eslint-disable-next-line @next/internal/no-as-any -- inspecting private replayable buffer in unit test
    const chunksRef = (result as any)._replayable._chunks as Array<Uint8Array>
    const sliceSpy = jest.spyOn(chunksRef, 'slice')

    const consumed = result.consume() as import('node:stream').Readable

    expect(sliceSpy).not.toHaveBeenCalled()
    expect(() => result.tee()).toThrow(
      /Cannot tee a ReactServerResult that has already been consumed/
    )
    expect(() => result.consume()).toThrow(
      /Cannot consume a ReactServerResult that has already been consumed/
    )

    source.write(new Uint8Array([3, 4]))
    source.end()

    const [c1, c2] = await Promise.all([
      collectBytes(teed),
      collectBytes(consumed),
    ])

    expect(c1).toEqual([
      [1, 2],
      [3, 4],
    ])
    expect(c2).toEqual([
      [1, 2],
      [3, 4],
    ])
  })
})

describe('createDrainingNodeStream', () => {
  it('drains >32 objectMode Transform chunks without backpressure before consumer reads', async () => {
    const transform = new Transform({
      objectMode: true,
      transform(chunk: string | Uint8Array, _enc, cb) {
        cb(null, chunk)
      },
    })

    const drained = createDrainingNodeStream(transform)

    let sawBackpressure = false
    const expected: string[] = []
    for (let i = 0; i < 64; i++) {
      const value = `chunk-${i}`
      expected.push(value)
      if (!transform.write(value)) {
        sawBackpressure = true
      }
    }
    transform.end()

    expect(sawBackpressure).toBe(false)

    const received: string[] = []
    for await (const chunk of drained) {
      received.push(chunk as string)
    }
    expect(received).toEqual(expected)
  })

  it('defers source error until consumer reads when no error listener is attached yet', async () => {
    const source = new PassThrough()
    const drained = createDrainingNodeStream(source)

    const testError = new Error('early failure')
    source.destroy(testError)
    // Wait a tick with no error listener attached — should not crash process.
    await tick()

    const errorPromise = new Promise<Error>((resolve) => {
      drained.on('error', resolve)
    })
    drained.resume()

    expect(await errorPromise).toBe(testError)
  })

  it('rejects an active reader when the source closes without ending', async () => {
    const source = new PassThrough()
    const drained = createDrainingNodeStream(source)
    const result = collectBytes(drained)
    source.write(new Uint8Array([1]))
    source.destroy()

    await expect(result).rejects.toMatchObject({
      code: 'ERR_STREAM_PREMATURE_CLOSE',
    })
  })

  it('defers premature close until a reader attaches', async () => {
    const source = new PassThrough()
    const drained = createDrainingNodeStream(source)
    source.destroy()
    await tick()

    await expect(collectBytes(drained)).rejects.toMatchObject({
      code: 'ERR_STREAM_PREMATURE_CLOSE',
    })
  })

  it('destroys source when output stream is destroyed early', async () => {
    const source = new PassThrough()
    const drained = createDrainingNodeStream(source)

    const sourceClosed = new Promise<void>((resolve) => {
      source.on('close', resolve)
    })
    drained.destroy()
    await sourceClosed

    expect(source.destroyed).toBe(true)
  })
})

describe('ReplayableNodeStream premature close & deferred errors', () => {
  it('propagates ERR_STREAM_PREMATURE_CLOSE when source closes without end or error', async () => {
    const source = new PassThrough()
    const replay = new ReplayableNodeStream(source)
    source.write(new Uint8Array([1, 2]))
    const consumer = replay.consume()
    const result = collectBytes(consumer)
    source.destroy()

    await expect(result).rejects.toMatchObject({
      code: 'ERR_STREAM_PREMATURE_CLOSE',
    })
  })

  it('defers source errors until a replay consumer attaches an error listener', async () => {
    const source = new PassThrough()
    const replay = new ReplayableNodeStream(source)
    const consumer = replay.consume()
    const testError = new Error('deferred replay boom')
    source.destroy(testError)
    await tick()

    const errorPromise = new Promise<Error>((resolve) => {
      consumer.on('error', resolve)
    })
    consumer.resume()

    expect(await errorPromise).toBe(testError)
  })
})
