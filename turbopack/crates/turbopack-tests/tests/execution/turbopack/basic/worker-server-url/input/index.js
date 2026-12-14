function expectUnbundledUrl(url, name) {
  expect(url).toBeInstanceOf(URL)
  expect(url.protocol).toBe('file:')
  expect(url.pathname).toMatch(new RegExp(`/worker-server-url/input/${name}$`))
}

function expectBundledAssetUrl(url) {
  expect(url).toBeInstanceOf(URL)
  expect(url.pathname).toMatch(/\/asset\.[\w-]+\.txt$/)
  expect(url.toString()).not.toContain('/input/asset.txt')
}

it('does not emit static URL assets for browser workers on non-client targets while keeping import.meta valid', () => {
  const calls = []
  const origWorker = globalThis.Worker
  const origSharedWorker = globalThis.SharedWorker
  const origNavigatorDesc = Object.getOwnPropertyDescriptor(
    globalThis,
    'navigator'
  )

  try {
    globalThis.Worker = function FakeWorker(url, options) {
      calls.push({ kind: 'Worker', url, options })
    }
    globalThis.SharedWorker = function FakeSharedWorker(url) {
      calls.push({ kind: 'SharedWorker', url })
    }
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        serviceWorker: {
          register(url) {
            calls.push({ kind: 'ServiceWorker', url })
          },
        },
      },
    })

    // Second argument still resolves normal `new URL()` asset references.
    new Worker(new URL('./worker.ts', import.meta.url), {
      asset: new URL('./asset.txt', import.meta.url),
    })
    new SharedWorker(new URL('./shared-worker.ts', import.meta.url))
    navigator.serviceWorker.register(new URL('./sw.ts', import.meta.url))

    // Worker URLs held in local variables that are only passed to browser worker constructors.
    const workerUrl = new URL('./worker.ts', import.meta.url)
    new Worker(workerUrl)

    const multiWorkerUrl = new URL('./shared-worker.ts', import.meta.url)
    new Worker(multiWorkerUrl)
    new SharedWorker(multiWorkerUrl)

    const swUrl = new URL('./sw.ts', import.meta.url)
    navigator.serviceWorker.register(swUrl)

    // URL variables that also escape outside a worker constructor's first argument still emit
    // static URL asset references.
    const escapedUrl = new URL('./asset.txt', import.meta.url)
    const observed = escapedUrl
    new Worker(escapedUrl)

    const arg1Url = new URL('./asset.txt', import.meta.url)
    new Worker(arg1Url, { copy: arg1Url })

    expectBundledAssetUrl(observed)
  } finally {
    globalThis.Worker = origWorker
    globalThis.SharedWorker = origSharedWorker
    if (origNavigatorDesc) {
      Object.defineProperty(globalThis, 'navigator', origNavigatorDesc)
    } else {
      delete globalThis.navigator
    }
  }

  expect(calls).toHaveLength(9)
  expectUnbundledUrl(calls[0].url, 'worker.ts')
  expectBundledAssetUrl(calls[0].options.asset)
  expectUnbundledUrl(calls[1].url, 'shared-worker.ts')
  expectUnbundledUrl(calls[2].url, 'sw.ts')
  expectUnbundledUrl(calls[3].url, 'worker.ts')
  expectUnbundledUrl(calls[4].url, 'shared-worker.ts')
  expectUnbundledUrl(calls[5].url, 'shared-worker.ts')
  expectUnbundledUrl(calls[6].url, 'sw.ts')
  expectBundledAssetUrl(calls[7].url)
  expectBundledAssetUrl(calls[8].url)
  expectBundledAssetUrl(calls[8].options.copy)

  // Sibling `new URL()` calls in the same module are unaffected.
  expectBundledAssetUrl(new URL('./asset.txt', import.meta.url))
})
