/**
 * Single-reader stream fan-out backed by a shared chunk buffer.
 *
 * A single reader drains the upstream `ReadableStream` once into `chunks` and
 * pushes an isolated copy (`chunk.slice()`) of each chunk live to any active
 * consumer streams. Additional consumers (such as intra-request or
 * cross-request dedupe joiners) replay copies of already buffered chunks and
 * then receive copies of subsequent chunks as they arrive — avoiding chained
 * `ReadableStream.tee()` state machines while preserving binary-result
 * isolation when React Flight returns a `Uint8Array` view into a chunk.
 */
export class BufferedStream {
  public readonly chunks: Uint8Array[] = []
  private readonly consumers = new Set<
    ReadableStreamDefaultController<Uint8Array>
  >()
  private done = false
  private hasError = false
  private error: unknown = undefined

  push(chunk: Uint8Array): void {
    this.chunks.push(chunk)
    for (const controller of this.consumers) {
      controller.enqueue(chunk.slice())
    }
  }

  close(): void {
    this.done = true
    for (const controller of this.consumers) {
      controller.close()
    }
    this.consumers.clear()
  }

  fail(error: unknown): void {
    this.hasError = true
    this.error = error
    for (const controller of this.consumers) {
      controller.error(error)
    }
    this.consumers.clear()
  }

  createStream(): ReadableStream<Uint8Array> {
    const chunks = this.chunks
    const consumers = this.consumers
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined

    return new ReadableStream<Uint8Array>({
      start: (controller) => {
        for (let i = 0; i < chunks.length; i++) {
          controller.enqueue(chunks[i].slice())
        }
        if (this.hasError) {
          controller.error(this.error)
        } else if (this.done) {
          controller.close()
        } else {
          controllerRef = controller
          consumers.add(controller)
        }
      },
      cancel: () => {
        if (controllerRef !== undefined) {
          consumers.delete(controllerRef)
          controllerRef = undefined
        }
      },
    })
  }
}
