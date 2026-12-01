import { nextTestSetup } from 'e2e-utils'
import { retry, waitFor } from 'next-test-utils'

// Regression test for a Turbopack dev reload loop: after restarting `next dev` on
// a warm persistent dev cache, the first HMR update for the client entry chunk
// list was `restart` on every new subscription, so the page full-reloaded
// forever (https://github.com/vercel/next.js/issues/100251,
// https://github.com/vercel/next.js/issues/100267).
//
// The trigger is timing dependent. A session with client-side navigations must
// have been persisted, the restarted server must see a different inlined
// `NEXT_PUBLIC_` value, and a route handler must be compiled before the page
// loads. A single restart did not always loop, so the cycle is repeated.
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
      // Persist quickly and even for tiny sessions, so each stop below
      // happens after a snapshot was written.
      TURBO_ENGINE_SNAPSHOT_IDLE_TIMEOUT_MILLIS: '1000',
      TURBO_ENGINE_SNAPSHOT_MIN_ACTIVE_TIME_MILLIS: '0',
    },
  })

  const RESTART_CYCLES = 6
  const OBSERVE_MS = 8_000

  it('loads the page once after each restart instead of reloading in a loop', async () => {
    for (let cycle = 1; cycle <= RESTART_CYCLES; cycle++) {
      // Build up the cached session: a full load, client-side navigations,
      // then another full load.
      const session = await next.browser('/')
      await session.elementByCss('#to-other').click()
      await session.waitForElementByCss('#other')
      await session.elementByCss('#to-third').click()
      await session.waitForElementByCss('#third')
      await session.get(next.url + '/')
      await session.waitForElementByCss('#home')
      await session.close()

      // Let the persistent cache write a snapshot, then stop gracefully.
      await waitFor(3_000)
      await next.stop('SIGTERM')
      await next.start({
        env: { NEXT_PUBLIC_RESTART_VALUE: `restart-${cycle}` },
      })

      // A route handler is compiled by the restarted server first.
      const ping = await next.fetch('/api/ping')
      expect(await ping.text()).toBe('pong')

      const browser = await next.browser('/')
      let documentLoads = 0
      browser.on('request', (request) => {
        if (request.resourceType() === 'document') {
          documentLoads++
        }
      })
      await waitFor(OBSERVE_MS)

      // A looping page reloads many times per second. A healthy page does not
      // reload at all after its initial load.
      expect({ cycle, documentLoads }).toEqual({ cycle, documentLoads: 0 })
      await retry(async () => {
        expect(await browser.elementByCss('#home').text()).toBe('home')
        // The page renders the restarted server's inlined value.
        expect(await browser.elementByCss('#counter').text()).toContain(
          `restart-${cycle}`
        )
      })
      const restartFrames = (await browser.websocketFrames()).filter(
        ({ payload }) => String(payload).includes('"type":"restart"')
      )
      expect({ cycle, restartFrames: restartFrames.length }).toEqual({
        cycle,
        restartFrames: 0,
      })
      await browser.close()
    }
  })
})
