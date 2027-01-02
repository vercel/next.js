import http from 'node:http'
import { nextTestSetup } from 'e2e-utils'
import { findPort, retry } from 'next-test-utils'
import { load } from 'cheerio'

// Lives under `test/production` (`next start` only) because this test relies on
// a custom in-process `cacheHandlers` module synced over a local coordinator
// HTTP barrier and single-process `crossRequestPendingCacheInvocations` sharing;
// in deploy mode, ISR caching is handled outside the Next.js server by the
// Vercel Edge/Proxy layer and cannot reach a local coordinator endpoint.
describe('use-cache-stale-cross-request-join', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  let server: http.Server
  let staleGetStartedResolve: (() => void) | undefined
  let pendingHoldRes: http.ServerResponse | undefined

  beforeAll(async () => {
    const port = await findPort()
    server = http.createServer((req, res) => {
      if (req.url === '/hold-stale-get' && req.method === 'GET') {
        res.setHeader('Connection', 'close')
        res.statusCode = 200
        pendingHoldRes = res
        staleGetStartedResolve?.()
        return
      }
      res.setHeader('Connection', 'close')
      res.statusCode = 404
      res.end('not found')
    })
    await new Promise<void>((resolve) =>
      server.listen(port, '127.0.0.1', resolve)
    )
    next.env.TEST_COORDINATOR_URL = `http://127.0.0.1:${port}`
    next.env.NEXT_PRIVATE_DEBUG_CACHE = '1'
  })

  afterAll(() => {
    pendingHoldRes?.end('cleanup')
    server?.closeAllConnections?.()
    server?.close()
  })

  it('coalesces and regenerates stale entries when server-cache consumers join a cross-request dynamic read', async () => {
    await next.build()
    const manifest = JSON.parse(
      await next.readFile('.next/prerender-manifest.json')
    )
    const previewModeId: string = manifest.preview.previewModeId

    await next.start({ skipBuild: true })

    // 1. Populate the cached entry on a static/ISR route.
    const initialRes = await next.fetch('/test-slug')
    expect(initialRes.status).toBe(200)
    const initialValue = load(await initialRes.text())('#value').text()
    expect(initialValue).toBe('test-slug:1')

    // 2. Mark the tag stale so the cache handler returns revalidate: -1.
    const revalTagRes = await next.fetch('/revalidate', { method: 'POST' })
    expect(revalTagRes.status).toBe(200)

    const waitForStaleGet = new Promise<void>((resolve) => {
      staleGetStartedResolve = resolve
    })

    // 3. Start a dynamic request whose handler get() blocks until released.
    const peekPromise = next.fetch('/peek/test-slug')
    await waitForStaleGet

    const joinCountBefore = (
      next.cliOutput.match(/joining pending cross-request invocation/g) ?? []
    ).length

    // 4. Dispatch concurrent on-demand ISR revalidations on two distinct routes
    // sharing getCachedValue('test-slug') so ResponseCache does not coalesce them
    // at the route layer before entering use-cache.
    const revalPromise1 = next.fetch('/test-slug', {
      headers: {
        'x-prerender-revalidate': previewModeId,
      },
    })
    const revalPromise2 = next.fetch('/other/test-slug', {
      headers: {
        'x-prerender-revalidate': previewModeId,
      },
    })

    try {
      // Wait until both ISR requests have deterministically joined the pending
      // cross-request invocation before releasing the dynamic handler read.
      await retry(async () => {
        const joinCountNow = (
          next.cliOutput.match(/joining pending cross-request invocation/g) ??
          []
        ).length
        expect(joinCountNow - joinCountBefore).toBeGreaterThanOrEqual(2)
      })
    } finally {
      pendingHoldRes?.end('release')
    }

    const [peekRes, revalRes1, revalRes2] = await Promise.all([
      peekPromise,
      revalPromise1,
      revalPromise2,
    ])
    expect(peekRes.status).toBe(200)
    expect(revalRes1.status).toBe(200)
    expect(revalRes2.status).toBe(200)
    expect(revalRes1.headers.get('x-nextjs-cache')).toBe('REVALIDATED')
    expect(revalRes2.headers.get('x-nextjs-cache')).toBe('REVALIDATED')

    const value1 = load(await revalRes1.text())('#value').text()
    const value2 = load(await revalRes2.text())('#value').text()
    // Single-flight deduplication: both concurrent ISR retries coalesce onto
    // one regeneration instead of stampeding.
    expect(value1).toMatch(/^test-slug:\d+$/)
    expect(value1).not.toBe(initialValue)
    expect(value2).toBe(value1)
    expect(next.cliOutput).not.toContain(
      'Invalid revalidate configuration provided'
    )
  })
})
