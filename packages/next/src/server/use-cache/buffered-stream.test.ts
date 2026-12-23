import { BufferedStream } from './buffered-stream'

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let out = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    out += decoder.decode(value, { stream: true })
  }
  return out + decoder.decode()
}

async function readFirstChunk(
  stream: ReadableStream<Uint8Array>
): Promise<Uint8Array> {
  const reader = stream.getReader()
  const { value } = await reader.read()
  await reader.cancel()
  return value!
}

describe('BufferedStream', () => {
  const encoder = new TextEncoder()

  it('streams chunks live to concurrent consumers and replays to late consumers', async () => {
    const buffered = new BufferedStream()
    const consumer1 = buffered.createStream()

    buffered.push(encoder.encode('hello '))
    const consumer2 = buffered.createStream()
    buffered.push(encoder.encode('world'))
    buffered.close()

    const consumer3 = buffered.createStream()

    const [r1, r2, r3] = await Promise.all([
      readAll(consumer1),
      readAll(consumer2),
      readAll(consumer3),
    ])
    expect(r1).toBe('hello world')
    expect(r2).toBe('hello world')
    expect(r3).toBe('hello world')
    expect(buffered.chunks).toHaveLength(2)
  })

  it('isolates chunk buffers across concurrent consumers, late joiners, and retained chunks', async () => {
    const buffered = new BufferedStream()
    const consumer1 = buffered.createStream()
    const consumer2 = buffered.createStream()

    buffered.push(new Uint8Array([10, 20, 30]))
    buffered.close()

    const chunk1 = await readFirstChunk(consumer1)
    chunk1[0] = 99

    const chunk2 = await readFirstChunk(consumer2)
    const lateConsumer = buffered.createStream()
    const chunk3 = await readFirstChunk(lateConsumer)

    expect(Array.from(chunk2)).toEqual([10, 20, 30])
    expect(Array.from(chunk3)).toEqual([10, 20, 30])
    expect(Array.from(buffered.chunks[0])).toEqual([10, 20, 30])
  })

  it('propagates errors to active and future consumers', async () => {
    const buffered = new BufferedStream()
    const consumer1 = buffered.createStream()
    buffered.push(encoder.encode('partial'))

    const boom = new Error('upstream failed')
    buffered.fail(boom)

    const consumer2 = buffered.createStream()

    await expect(readAll(consumer1)).rejects.toThrow('upstream failed')
    await expect(readAll(consumer2)).rejects.toThrow('upstream failed')
  })

  it('allows one consumer to cancel without affecting other consumers or buffering', async () => {
    const buffered = new BufferedStream()
    const canceled = buffered.createStream()
    const active = buffered.createStream()

    buffered.push(encoder.encode('chunk1-'))
    await canceled.cancel()
    buffered.push(encoder.encode('chunk2'))
    buffered.close()

    expect(await readAll(active)).toBe('chunk1-chunk2')
    expect(buffered.chunks).toHaveLength(2)
  })
})
