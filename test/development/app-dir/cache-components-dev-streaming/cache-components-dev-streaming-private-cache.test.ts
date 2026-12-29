import { nextTestSetup } from 'e2e-utils'
import { waitFor } from 'next-test-utils'
import { observeNodeAppearances } from '../cache-components-dev-streaming-utils'

describe('cache-components-dev-streaming', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('shows the private-cache fallback on a cold client navigation but not on a warm one', async () => {
    // Uses a runtime-prefetch route, whose cached content belongs to the
    // runtime shell stage. On a warm navigation the client defers revealing
    // the response (via `_revealAfter`) until the server has flushed the shell,
    // so the content arrives with the shell and the fallback isn't shown.
    const browser = await next.browser('/')

    // Cold navigation: the cache misses and fills in the background, so the
    // fallback is shown until the content streams in.
    await browser
      .elementByCss('a[href="/use-cache-private-runtime-prefetch"]')
      .click()
    expect(await browser.elementByCss('#private-fallback').text()).toBe(
      'Loading...'
    )
    expect(await browser.elementByCss('#private').text()).toBeDateString()

    // Wait for the background write to settle so the next navigation hits the
    // warm entry instead of racing a pending write.
    await waitFor(2000)

    // Hard-reload home so the first navigation below is a fresh, unknown-route
    // nav. An unknown route has no prior cache entry, so the server sends the
    // content inline in the seed (rather than the dynamic-only delta a known
    // route gets), and that inline reveal is gated on `_revealAfter` too, so
    // even this first nav delivers the content with the shell. Later iterations
    // navigate via back()/forward, exercising the known-route deferred-RSC
    // path.
    await browser.loadPage(new URL('/', next.url).href)

    // Warm navigation: record whether the fallback ever enters the DOM during
    // the navigation, even briefly. It shouldn't, since the warm content is
    // delivered with the shell.
    const fallbackObserver = observeNodeAppearances(browser, [
      'private-fallback',
    ])

    await fallbackObserver.observe()

    // Regression test for a rare client-side race the `_revealAfter` gate
    // fixes. The Flight client decodes the response incrementally, so before
    // the gate React Fiber could occasionally commit the fallback before the
    // children's row was processed, even though the warm content is delivered
    // with the shell. Deferring the reveal until `_revealAfter` settles means
    // the children are decoded by the time React reads them, so the fallback no
    // longer appears. The race was timing-dependent, so a single navigation
    // would catch a regression only by luck; we repeat the warm navigation many
    // times and assert the fallback never enters the DOM.
    for (let i = 0; i < 100; i++) {
      await browser
        .elementByCss('a[href="/use-cache-private-runtime-prefetch"]')
        .click()
      expect(await browser.elementByCss('#private').text()).toBeDateString()
      await browser.back()
    }

    const appearanceCounts = await fallbackObserver.getResult()
    expect(appearanceCounts).toEqual({
      'private-fallback': 0,
    })
  })
})
