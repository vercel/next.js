import { nextTestSetup } from 'e2e-utils'
import { shouldUseTurbopack } from 'next-test-utils'

export const TELEMETRY_EVENT_NAME = 'NEXT_EDGE_ALLOW_DYNAMIC_USED'
export const LIB_PATH = 'node_modules/lib/index.js'

// Webpack builds can exceed the default 60s timeout on slow CI runners.
jest.setTimeout(120 * 1000)

export function setupProduction() {
  const { next, isTurbopack, skipped } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    env: shouldUseTurbopack() ? {} : { NEXT_TELEMETRY_DEBUG: '1' },
  })
  if (skipped) return { next, isTurbopack, skipped }

  let originalApiRoute: string
  let originalMiddleware: string
  let originalLib: string

  beforeAll(async () => {
    originalApiRoute = await next.readFile('pages/api/route.js')
    originalMiddleware = await next.readFile('middleware.js')
    // Handle lib file which might not exist or be empty
    try {
      originalLib = await next.readFile(LIB_PATH)
    } catch (e) {
      // File doesn't exist, use default content
      originalLib = '// populated by tests\n'
    }
  })

  afterEach(async () => {
    // Production-mode tests that reach `next.start()` normally call
    // `next.stop()` themselves, but if a test times out or throws before
    // that we would otherwise leave the server running and every later
    // `next.build()` call would fail with
    // "can not run export while server is running". Stopping here is a
    // no-op when the server is already stopped.
    try {
      await next.stop()
    } catch {}
    await next.patchFile('pages/api/route.js', originalApiRoute)
    await next.patchFile('middleware.js', originalMiddleware)
    await next.patchFile(LIB_PATH, originalLib)
    // Webpack treats `node_modules` as a "managed path" in its snapshot
    // config, so changes to `node_modules/lib/index.js` between test
    // cases are not invalidated from webpack's persistent build cache
    // at `.next/cache/webpack`. That causes later builds to re-use a
    // stale compiled `lib` module from a previous test (e.g. still
    // containing `hasUnusedDynamic`), which can trip the
    // `unstable_allowDynamic` analyzer. Drop the entire `.next` dir
    // between cases so each build reads `lib` fresh. Turbopack does
    // not share this cache and does not need the workaround.
    if (!isTurbopack) {
      await next.deleteFile('.next')
    }
  })

  return { next, isTurbopack, skipped }
}
