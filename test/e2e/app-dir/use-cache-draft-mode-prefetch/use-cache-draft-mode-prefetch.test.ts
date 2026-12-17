import { nextTestSetup } from 'e2e-utils'
import type * as Playwright from 'playwright'
import { createRouterAct } from 'router-act'

// The test relies on a client prefetch, which isn't issued in development.
// @force-gate !dev
describe('use-cache-draft-mode-prefetch', () => {
  const { next, isNextDeploy } = nextTestSetup({
    files: __dirname,
  })

  it('does not log a cache miss after cache warming when prefetching in Draft Mode', async () => {
    let page!: Playwright.Page
    // The route handler enables Draft Mode and redirects to the home page.
    const browser = await next.browser('/enable-draft', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page)
    const outputIndex = next.cliOutput.length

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

    // Runtime logs aren't part of the CLI output of a deployment.
    if (!isNextDeploy) {
      expect(next.cliOutput.slice(outputIndex)).not.toContain(
        'Unexpected cache miss after cache warming phase'
      )
    }
  })
})
