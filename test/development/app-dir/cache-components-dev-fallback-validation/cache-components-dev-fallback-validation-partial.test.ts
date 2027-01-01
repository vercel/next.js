import { nextTestSetup, type Playwright } from 'e2e-utils'
import { getDevCliValidationOutput } from 'e2e-utils/instant-validation'
import { waitForNoRedbox } from 'next-test-utils'

describe('Cache Components Fallback Validation', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: { NEXT_TEST_LOG_VALIDATION: '1' },
  })

  async function expectNoValidationErrors(browser: Playwright) {
    expect(
      await getDevCliValidationOutput(await browser.url(), () => next.cliOutput)
    ).not.toContain('Error: Route')
    await waitForNoRedbox(browser)
  }

  it('should warn about missing Suspense when accessing params if static params are partially known at build time', async () => {
    // when the params are partially complete we don't expect to see any errors awaiting the params that are known
    // but do expect errors awaiting the params that are not known if not inside a Suspense boundary.
    const browser = await next.browser(
      '/partial/prerendered/wrapped/prerendered'
    )
    await expectNoValidationErrors(browser)

    await browser.loadPage(`${next.url}/partial/prerendered/wrapped/novel`)
    await expectNoValidationErrors(browser)

    await browser.loadPage(`${next.url}/partial/novel/wrapped/novel`)
    await expectNoValidationErrors(browser)

    await browser.loadPage(
      `${next.url}/partial/prerendered/unwrapped/prerendered`
    )
    await expect(browser).toDisplayCollapsedRedbox(`
     {
       "description": "Next.js encountered runtime data during prerendering.",
       "environmentLabel": "Server",
       "label": "Blocking Route",
       "source": "app/partial/[top]/unwrapped/[bottom]/page.tsx (6:26) @ Page
     > 6 |       Top: {(await props.params).top}, Bottom: {(await props.params).bottom}
         |                          ^",
       "stack": [
         "Page app/partial/[top]/unwrapped/[bottom]/page.tsx (6:26)",
       ],
     }
    `)

    await browser.loadPage(`${next.url}/partial/prerendered/unwrapped/novel`)
    await expect(browser).toDisplayCollapsedRedbox(`
     {
       "description": "Next.js encountered runtime data during prerendering.",
       "environmentLabel": "Server",
       "label": "Blocking Route",
       "source": "app/partial/[top]/unwrapped/[bottom]/page.tsx (6:26) @ Page
     > 6 |       Top: {(await props.params).top}, Bottom: {(await props.params).bottom}
         |                          ^",
       "stack": [
         "Page app/partial/[top]/unwrapped/[bottom]/page.tsx (6:26)",
       ],
     }
    `)

    await browser.loadPage(`${next.url}/partial/novel/unwrapped/novel`)
    await expect(browser).toDisplayCollapsedRedbox(`
     {
       "description": "Next.js encountered runtime data during prerendering.",
       "environmentLabel": "Server",
       "label": "Blocking Route",
       "source": "app/partial/[top]/unwrapped/[bottom]/page.tsx (6:26) @ Page
     > 6 |       Top: {(await props.params).top}, Bottom: {(await props.params).bottom}
         |                          ^",
       "stack": [
         "Page app/partial/[top]/unwrapped/[bottom]/page.tsx (6:26)",
       ],
     }
    `)
  })
})
