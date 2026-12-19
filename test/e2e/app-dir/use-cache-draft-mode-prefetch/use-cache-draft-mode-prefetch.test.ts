import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import type * as Playwright from 'playwright'
import { createRouterAct } from 'router-act'
import type { NextDeployInstance } from '../../../lib/next-modes/next-deploy'

// The test relies on a client prefetch, which isn't issued in development.
// @force-gate !dev
describe('use-cache-draft-mode-prefetch', () => {
  const { next, isNextDeploy } = nextTestSetup({
    files: __dirname,
  })

  // Deployment runtime logs become available with a delay, so the test polls
  // them for up to a minute after the prefetch and navigation.
  const LOG_POLL_TIMEOUT = 60_000

  it('does not log a cache miss after cache warming when prefetching in Draft Mode', async () => {
    let page!: Playwright.Page
    // The route handler enables Draft Mode and redirects to the home page.
    const browser = await next.browser('/enable-draft', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page)
    const getOutput = next.getCliOutputFromHere()
    const since = new Date()

    // A full prefetch of /teams includes a runtime prerender, which first warms
    // the cache and then renders the final prerender from the warmed entries.
    await act(async () => {
      await browser.elementByCss('input[data-link-accordion="/teams"]').click()
    })

    await act(async () => {
      await browser.elementByCss('a[href="/teams"]').click()
    })

    expect(await browser.elementById('teams').text()).toBe(
      'Ashby, Brook, Calder'
    )

    // Custom deploy scripts do not expose runtime logs through the harness.
    if (
      isNextDeploy &&
      (process.env.NEXT_TEST_DEPLOY_SCRIPT_PATH ||
        process.env.NEXT_TEST_DEPLOY_LOGS_SCRIPT_PATH)
    ) {
      return
    }

    // Asserting that a log is absent needs the logs of the prefetch to be
    // available. Waiting for a marker that is logged after the prefetch makes
    // that likely, though logs of separate requests aren't strictly ordered.
    const marker = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const markerResponse = await next.fetch(`/log-marker?marker=${marker}`)
    expect(markerResponse.status).toBe(200)

    const deadline = Date.now() + LOG_POLL_TIMEOUT
    let output = ''
    await retry(
      async () => {
        output = isNextDeploy
          ? await (next as NextDeployInstance).getRuntimeLogs({
              since,
              deadline,
            })
          : getOutput()
        expect(output).toContain(`log-marker: ${marker}`)
      },
      LOG_POLL_TIMEOUT,
      1_000
    )

    expect(output).not.toContain(
      'Unexpected cache miss after cache warming phase'
    )
  }, 120_000)
})
