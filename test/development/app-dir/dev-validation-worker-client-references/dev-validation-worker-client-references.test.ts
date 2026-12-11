import { nextTestSetup } from 'e2e-utils'
import type { NextInstance } from 'e2e-utils'
import { getDevCliValidationOutput } from 'e2e-utils/instant-validation'
import {
  getClientReferenceManifest,
  waitForNoErrorToast,
} from 'next-test-utils'

/**
 * Returns the `rscModuleMapping` chunks of the route's own `client.tsx` proxy.
 */
function getProxyRscChunks(
  next: NextInstance,
  route: string
): readonly string[] {
  const manifest = getClientReferenceManifest(next, `${route}/page`)
  const clientModule = Object.entries(manifest.clientModules).find(([key]) =>
    key.includes(`app${route}/client.tsx`)
  )
  expect(clientModule).toBeDefined()
  const rscEntry = manifest.rscModuleMapping[clientModule![1].id]
  expect(rscEntry).toBeDefined()
  return rscEntry['*'].chunks
}

// The validation worker is only supported with Turbopack. With Webpack,
// validation runs in process, and must pass as well. The RSC chunks of client
// reference proxies are only emitted by Turbopack, so their assertions are
// Turbopack-only.
describe('dev-validation-worker-client-references', () => {
  const { next, isTurbopack } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    env: { NEXT_TEST_LOG_VALIDATION: '1' },
  })

  // Start a fresh worker for each route. Updates from compiling a later route
  // can otherwise register its proxy in the worker before validation starts.
  beforeEach(async () => {
    await next.start()
  })
  afterEach(async () => {
    await next.stop()
  })

  it.each(['/async-import', '/nested-import'])(
    'validates a dynamically imported client component at %s',
    async (pathname) => {
      const outputIndex = next.cliOutput.length
      const browser = await next.browser(pathname)
      expect(await browser.elementByCss('#client').text()).toBe(
        'Hello from client'
      )

      // The worker must validate the transported Flight without executing the
      // server component's dynamic imports again.
      expect(
        await getDevCliValidationOutput(await browser.url(), () =>
          next.cliOutput.slice(outputIndex)
        )
      ).toBe('')
      await waitForNoErrorToast(browser)

      if (!isTurbopack) return

      // The proxy is not in the RSC entry chunks, so the manifest lists the
      // RSC chunks that contain it. They contain only the proxy, not the
      // client component or the server component that imports it.
      const chunks = getProxyRscChunks(next, pathname)
      expect(chunks.length).toBeGreaterThan(0)
      let proxyFound = false
      for (const chunk of chunks) {
        expect(chunk).toMatch(/^server\/chunks\//)
        const content = await next.readFile(`.next/dev/${chunk}`)
        if (content.includes(`app${pathname}/client.tsx`)) {
          proxyFound = true
        }
        expect(content).not.toContain('Hello from client')
        expect(content).not.toContain('client import</h1>')
        expect(content).not.toContain('Nested async client import')
        expect(content).not.toContain('Async client import')
      }
      expect(proxyFound).toBe(true)
    }
  )

  it('needs no extra RSC chunks for a client component in the entry chunks', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/direct-import')
    expect(await browser.elementByCss('#client').text()).toBe(
      'Hello from client'
    )
    expect(
      await getDevCliValidationOutput(await browser.url(), () =>
        next.cliOutput.slice(outputIndex)
      )
    ).toBe('')
    await waitForNoErrorToast(browser)

    if (isTurbopack) {
      expect(getProxyRscChunks(next, '/direct-import')).toEqual([])
    }
  })
})

// Only meaningful with Turbopack: Webpack never runs the validation worker,
// and doesn't emit RSC chunks for client reference proxies.
// @force-gate turbopack
describe('dev-validation-worker-client-references (worker disabled)', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    overrideFiles: {
      'next.config.ts': `
        import type { NextConfig } from 'next'

        const nextConfig: NextConfig = {
          cacheComponents: true,
          experimental: {
            devValidationWorker: false,
          },
        }

        export default nextConfig
      `,
    },
  })

  it('still emits RSC chunks for client reference proxies', async () => {
    const browser = await next.browser('/async-import')
    expect(await browser.elementByCss('#client').text()).toBe(
      'Hello from client'
    )
    expect(getProxyRscChunks(next, '/async-import')).not.toEqual([])
  })
})
