const noop = () => {}

let registry: FinalizationRegistry<WeakRef<ReadableStream>> | undefined

if (globalThis.FinalizationRegistry) {
  registry = new FinalizationRegistry((weakRef: WeakRef<ReadableStream>) => {
    const stream = weakRef.deref()
    if (stream && !stream.locked) {
      // Cleanup can run after the body has errored, even when its reader caught
      // the error. Keep this best-effort cancellation from becoming unhandled.
      stream.cancel('Response object has been garbage collected').catch(noop)
    }
  })
}

/**
 * Wraps a tee branch so that cancelling it settles immediately.
 *
 * Per the Streams spec, the promise returned by `cancel()` on a tee branch
 * stays pending until the other branch is also cancelled or fully read. Here
 * the other branch is often kept around on purpose (e.g. for request
 * memoization), so a consumer that awaits `response.body.cancel()` would hang
 * forever. The wrapper still cancels the underlying branch, but doesn't wait
 * for the sibling.
 */
function withNonBlockingCancel(branch: ReadableStream): ReadableStream {
  const reader = branch.getReader()
  return new ReadableStream(
    {
      async pull(controller) {
        try {
          const { done, value } = await reader.read()
          if (done) {
            controller.close()
          } else {
            controller.enqueue(value)
          }
        } catch (error) {
          controller.error(error)
        }
      },
      cancel(reason) {
        // Don't wait for the sibling branch to be cancelled as well.
        reader.cancel(reason).catch(noop)
      },
    },
    // Only read from the branch when the consumer asks for data.
    { highWaterMark: 0 }
  )
}

/**
 * Clones a response by teeing the body so we can return two independent
 * ReadableStreams from it. This avoids the bug in the undici library around
 * response cloning.
 *
 * After cloning, the original response's body will be consumed and closed.
 *
 * @see https://github.com/vercel/next.js/pull/73274
 *
 * @param original - The original response to clone.
 * @returns A tuple containing two independent clones of the original response.
 */
export function cloneResponse(original: Response): [Response, Response] {
  // If the response has no body, then we can just return the original response
  // twice because it's immutable.
  if (!original.body) {
    return [original, original]
  }

  const [tee1, tee2] = original.body.tee()
  const body1 = withNonBlockingCancel(tee1)
  const body2 = withNonBlockingCancel(tee2)

  const cloned1 = new Response(body1, {
    status: original.status,
    statusText: original.statusText,
    headers: original.headers,
  })

  Object.defineProperty(cloned1, 'url', {
    value: original.url,
    // How the original response.url behaves
    configurable: true,
    enumerable: true,
    writable: false,
  })

  const cloned2 = new Response(body2, {
    status: original.status,
    statusText: original.statusText,
    headers: original.headers,
  })

  Object.defineProperty(cloned2, 'url', {
    value: original.url,
    // How the original response.url behaves
    configurable: true,
    enumerable: true,
    writable: false,
  })

  // The Fetch Standard allows users to skip consuming the response body by
  // relying on garbage collection to release connection resources.
  // https://github.com/nodejs/undici?tab=readme-ov-file#garbage-collection
  //
  // To cancel the stream you then need to cancel both resulting branches.
  // Teeing a stream will generally lock it for the duration, preventing other
  // readers from locking it.
  // https://developer.mozilla.org/en-US/docs/Web/API/ReadableStream/tee
  if (registry) {
    if (cloned1.body) {
      registry.register(cloned1, new WeakRef(cloned1.body))
    }

    if (cloned2.body) {
      registry.register(cloned2, new WeakRef(cloned2.body))
    }
  }

  return [cloned1, cloned2]
}
