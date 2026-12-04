/**
 * @jest-environment node
 */

describe('cloneResponse', () => {
  let cloneResponse: typeof import('../../packages/next/src/server/lib/clone-response').cloneResponse
  let finalize: (ref: WeakRef<ReadableStream>) => void
  let register: jest.Mock

  beforeEach(() => {
    register = jest.fn()
    // Control finalization without depending on when the garbage collector runs.
    const registry = jest
      .spyOn(globalThis, 'FinalizationRegistry')
      .mockImplementation((callback) => {
        finalize = callback
        return { register } as unknown as FinalizationRegistry<unknown>
      })

    try {
      jest.isolateModules(() => {
        cloneResponse =
          require('../../packages/next/src/server/lib/clone-response').cloneResponse
      })
    } finally {
      registry.mockRestore()
    }
  })

  it('handles cleanup failure after the consumer catches a body error', async () => {
    let controller: ReadableStreamDefaultController
    const original = new Response(
      new ReadableStream({
        start(value) {
          controller = value
        },
      })
    )
    const [consumed, unused] = cloneResponse(original)
    const read = consumed.json()
    const error = new TypeError('terminated')

    controller!.error(error)
    await expect(read).rejects.toBe(error)
    expect(unused.body!.locked).toBe(false)

    const unusedRef = register.mock.calls.find(
      ([response]) => response === unused
    )![1]
    finalize(unusedRef)

    // An ignored cancellation rejection is reported on the next event-loop turn.
    await new Promise<void>((resolve) => setImmediate(resolve))
  })

  it('settles cancel() on one body without waiting for the other', async () => {
    const original = new Response(
      new ReadableStream({
        // Never closes, like a long-lived streaming response.
        pull(controller) {
          controller.enqueue(new Uint8Array([1]))
        },
      })
    )
    const [first, second] = cloneResponse(original)

    await expect(first.body!.cancel()).resolves.toBeUndefined()
    // The retained sibling must stay usable and not be locked or cancelled.
    expect(second.body!.locked).toBe(false)
    const { done } = await second.body!.getReader().read()
    expect(done).toBe(false)
  })

  it('keeps both cloned bodies independently readable', async () => {
    const [first, second] = cloneResponse(new Response('value'))

    expect(await Promise.all([first.text(), second.text()])).toEqual([
      'value',
      'value',
    ])
  })
})
