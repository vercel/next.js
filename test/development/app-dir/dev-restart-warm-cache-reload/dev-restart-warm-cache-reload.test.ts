import { nextTestSetup } from 'e2e-utils'
import fs from 'fs/promises'
import { retry, waitFor } from 'next-test-utils'
import path from 'path'
import type { Page, Request } from 'playwright'

// Regression test for a Turbopack dev reload loop: after restarting `next dev` on
// a warm persistent dev cache, the first HMR update for the client entry chunk
// list was `restart` on every new subscription, so the page full-reloaded
// forever. Reported in https://github.com/vercel/next.js/issues/100251 and
// https://github.com/vercel/next.js/issues/100267; the steps below are adapted
// from the public reproductions linked there.
//
// The loop was timing dependent and did not start on every restart, so the
// restart cycle is repeated. Each cycle exercises the steps known to reproduce
// it: a persisted session with client-side navigations, a restart with a
// different inlined `NEXT_PUBLIC_` value, and a route handler compiled before
// the page loads.
//
// The persistent dev cache and the HMR protocol under test are Turbopack's.
// @force-gate turbopack
describe('dev restart on a warm Turbopack dev cache', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    forcedPort: 'random',
    env: {
      // Test directories are fresh, so a dirty git checkout must not disable
      // the persistent cache.
      TURBO_ENGINE_IGNORE_DIRTY: '1',
      // Persist quickly and even for tiny sessions.
      TURBO_ENGINE_SNAPSHOT_IDLE_TIMEOUT_MILLIS: '1000',
      TURBO_ENGINE_SNAPSHOT_MIN_ACTIVE_TIME_MILLIS: '0',
    },
  })

  const RESTART_CYCLES = 6
  const OBSERVE_MS = 8_000

  /** Latest modification time of any file in the Turbopack persistent cache. */
  async function latestCacheWrite(): Promise<number> {
    let latest = 0
    const entries = await fs
      .readdir(path.join(next.testDir, '.next'), {
        recursive: true,
        withFileTypes: true,
      })
      .catch(() => [])
    for (const entry of entries) {
      const dir = entry.parentPath
      if (!entry.isFile() || !dir.includes(`cache${path.sep}turbopack`)) {
        continue
      }
      const stat = await fs.stat(path.join(dir, entry.name)).catch(() => null)
      if (stat) {
        latest = Math.max(latest, stat.mtimeMs)
      }
    }
    return latest
  }

  it('loads the page once after each restart instead of reloading in a loop', async () => {
    for (let cycle = 1; cycle <= RESTART_CYCLES; cycle++) {
      // Build up the cached session: a full load, client-side navigations,
      // then another full load.
      const session = await next.browser('/')
      try {
        // Wait for hydration, so the links below navigate client-side.
        await session.elementByCss('#counter').click()
        await retry(async () => {
          expect(await session.elementByCss('#counter').text()).toMatch(/: 1$/)
        })
        await session.eval('window.__clientSession = true')
        await session.elementByCss('#to-other').click()
        await session.waitForElementByCss('#other')
        await session.elementByCss('#to-third').click()
        await session.waitForElementByCss('#third')
        expect(await session.eval('window.__clientSession')).toBe(true)
        await session.get(next.url + '/')
        await session.waitForElementByCss('#home')
      } finally {
        await session.close()
      }

      // Let the persistent cache write this session, then stop gracefully. A
      // snapshot is written once the server has been idle for the configured
      // 1 s, so wait past that and until the cache has stopped changing.
      await waitFor(2_000)
      await retry(
        async () => {
          const latest = await latestCacheWrite()
          expect(latest).toBeGreaterThan(0)
          expect(Date.now() - latest).toBeGreaterThan(1_000)
        },
        10_000,
        250
      )
      await next.stop('SIGTERM')
      await next.start({
        env: { NEXT_PUBLIC_RESTART_VALUE: `restart-${cycle}` },
      })

      // A route handler is compiled by the restarted server first.
      const ping = await next.fetch('/api/ping')
      expect(await ping.text()).toBe('pong')

      const documentRequests: string[] = []
      const browser = await next.browser('/', {
        beforePageLoad(page: Page) {
          page.on('request', (request: Request) => {
            if (
              request.resourceType() === 'document' &&
              request.frame() === page.mainFrame()
            ) {
              documentRequests.push(request.url())
            }
          })
        },
      })
      try {
        // The page connected to the restarted server's HMR endpoint.
        await retry(async () => {
          const frames = await browser.websocketFrames()
          expect(
            frames.some(({ payload }) =>
              String(payload).includes('turbopack-connected')
            )
          ).toBe(true)
        })
        await waitFor(OBSERVE_MS)

        // A looping page reloads many times per second. A healthy page only
        // has its initial document request.
        expect({ cycle, documentRequests: documentRequests.length }).toEqual({
          cycle,
          documentRequests: 1,
        })
        const restartFrames = (await browser.websocketFrames()).filter(
          ({ payload }) => String(payload).includes('"type":"restart"')
        )
        expect({ cycle, restartFrames: restartFrames.length }).toEqual({
          cycle,
          restartFrames: 0,
        })
        // The page renders the restarted server's inlined value.
        expect(await browser.elementByCss('#counter').text()).toContain(
          `restart-${cycle}`
        )
      } finally {
        await browser.close()
      }
    }
  })
})
