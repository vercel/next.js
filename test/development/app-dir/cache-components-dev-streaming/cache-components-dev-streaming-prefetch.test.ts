import { nextTestSetup } from 'e2e-utils'
import { observeNodeAppearances } from '../cache-components-dev-streaming-utils'

describe('cache-components-dev-streaming', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('does not show a Suspense fallback for runtime-prefetchable content on a client navigation', async () => {
    const browser = await next.browser('/')

    // Record whether each Suspense fallback ever enters the DOM during the
    // upcoming navigation. We inspect added nodes rather than the live DOM, so
    // a fallback that's added and then quickly replaced is still caught.
    const fallbackObserver = observeNodeAppearances(browser, [
      'runtime-fallback',
      'dynamic-fallback',
    ])
    await fallbackObserver.observe()

    await browser.elementByCss('a[href="/runtime-prefetch"]').click()

    // Wait for the navigation to fully settle.
    expect(
      await browser.elementByCss('#runtime', { waitUntil: false }).text()
    ).toBe('runtime content')
    expect(
      await browser.elementByCss('#dynamic', { waitUntil: false }).text()
    ).toBe('dynamic content')

    const appearanceCounts = await fallbackObserver.getResult()
    // The runtime-prefetchable content was resolved before the response started
    // streaming, so its fallback was never rendered; the dynamic content's
    // fallback was.
    expect(appearanceCounts).toEqual({
      'runtime-fallback': 0,
      'dynamic-fallback': 1,
    })
  })

  describe('partial prefetching', () => {
    it('does not show a Suspense fallback for session data on a client navigation (auto prefetch)', async () => {
      const browser = await next.browser('/')

      // Record whether each Suspense fallback ever enters the DOM during the
      // upcoming navigation.
      const fallbackObserver = observeNodeAppearances(browser, [
        'session-fallback',
        'dynamic-fallback',
      ])
      await fallbackObserver.observe()

      await browser
        .elementByCss('a[href="/partial-prefetching/session-data"]')
        .click()

      // Wait for the navigation to fully settle.
      expect(
        await browser.elementByCss('#session-data', { waitUntil: false }).text()
      ).toBe('session content')
      expect(
        await browser.elementByCss('#dynamic-data', { waitUntil: false }).text()
      ).toBe('dynamic content')

      const appearanceCounts = await fallbackObserver.getResult()
      // The runtime shell was resolved before the response started
      // streaming, so its fallback was never rendered; the dynamic content's
      // fallback was.
      expect(appearanceCounts).toEqual({
        'session-fallback': 0,
        'dynamic-fallback': 1,
      })
    })

    // TODO(app-shells): for some reason we can't observe the fallback here
    // even though all the stream unblocking logic seems to work as intended.
    // NOTE: Deliberately doesn't use `it.failing` because it's too coarse-grained
    // and we want to document existing behavior.
    it('[FAILING] shows a Suspense fallback for session data on a client navigation when `ensureStatic = "shell"` is set (auto prefetch)', async () => {
      const browser = await next.browser('/')

      // Record whether each Suspense fallback ever enters the DOM during the
      // upcoming navigation.
      const fallbackObserver = observeNodeAppearances(browser, [
        'session-fallback',
        'dynamic-fallback',
      ])
      await fallbackObserver.observe()

      await browser
        .elementByCss(
          'a[href="/partial-prefetching/session-data-ensure-static"]'
        )
        .click()

      // Wait for the navigation to fully settle.
      expect(
        await browser.elementByCss('#session-data', { waitUntil: false }).text()
      ).toBe('session content')
      expect(
        await browser.elementByCss('#dynamic-data', { waitUntil: false }).text()
      ).toBe('dynamic content')

      const appearanceCounts = await fallbackObserver.getResult()
      expect(appearanceCounts).toEqual({
        // 'session-fallback': 1, // FAILING: expected behavior, doesn't currently work
        'session-fallback': 0,
        'dynamic-fallback': 1,
      })
    })

    // TODO(app-shells): for some reason we can't observe the fallback here
    // even though all the stream unblocking logic seems to work as intended.
    // NOTE: Deliberately doesn't use `it.failing` because it's too coarse-grained
    // and we want to document existing behavior.
    it('[FAILING] shows a Suspense fallback for link data on a client navigation (auto prefetch)', async () => {
      const browser = await next.browser('/')

      // Record whether each Suspense fallback ever enters the DOM during the
      // upcoming navigation.
      const fallbackObserver = observeNodeAppearances(browser, [
        'session-fallback',
        'link-fallback',
        'dynamic-fallback',
      ])
      await fallbackObserver.observe()

      await browser
        .elementByCss('a[href="/partial-prefetching/link-data?prefetch=auto"]')
        .click()

      // Wait for the navigation to fully settle.
      expect(
        await browser.elementByCss('#link-data', { waitUntil: false }).text()
      ).toBe('link content')
      expect(
        await browser.elementByCss('#dynamic-data', { waitUntil: false }).text()
      ).toBe('dynamic content')

      const appearanceCounts = await fallbackObserver.getResult()
      expect(appearanceCounts).toEqual({
        'session-fallback': 0,
        // 'link-fallback': 1, // FAILING: expected behavior, doesn't currently work
        'link-fallback': 0,
        'dynamic-fallback': 1,
      })
    })
  })
})
