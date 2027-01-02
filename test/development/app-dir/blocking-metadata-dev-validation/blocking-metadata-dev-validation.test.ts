import { nextTestSetup } from 'e2e-utils'
import { waitForValidation } from 'e2e-utils/instant-validation'
import { retry, waitForNoErrorToast } from 'next-test-utils'

describe('blocking-metadata-dev-validation', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: { NEXT_TEST_LOG_VALIDATION: '1' },
  })

  let cliOutputIndex = 0
  beforeEach(() => {
    cliOutputIndex = next.cliOutput.length
  })

  const getCliOutput = () => next.cliOutput.slice(cliOutputIndex)

  // Validation must reach the same verdict regardless of whether metadata
  // streams, so both variants share the same inline snapshots.
  describe.each([
    { description: 'streaming metadata', extraHTTPHeaders: undefined },
    // Matches `htmlLimitedBots` in the fixture's next.config.ts.
    // The `userAgent` option is ignored when the browser context is reused.
    {
      description: 'blocking metadata',
      extraHTTPHeaders: { 'user-agent': 'BlockingMetadataBot' },
    },
  ])('$description', ({ extraHTTPHeaders }) => {
    it('reports dynamic metadata on an otherwise static page', async () => {
      const browser = await next.browser('/static-body', { extraHTTPHeaders })
      await waitForValidation(await browser.url(), getCliOutput)

      await expect(browser).toDisplayCollapsedRedbox(`
       {
         "description": "Next.js encountered uncached data in generateMetadata().",
         "environmentLabel": "Server",
         "label": "Blocking Route",
         "source": "app/static-body/page.tsx (4:19) @ Module.generateMetadata
       > 4 |   await connection()
           |                   ^",
         "stack": [
           "Module.generateMetadata app/static-body/page.tsx (4:19)",
         ],
       }
      `)
    })

    it('reports dynamic metadata on an otherwise static page with instant = false', async () => {
      const browser = await next.browser('/instant-false', { extraHTTPHeaders })
      await waitForValidation(await browser.url(), getCliOutput)

      await expect(browser).toDisplayCollapsedRedbox(`
       {
         "description": "Next.js encountered uncached data in generateMetadata().",
         "environmentLabel": "Server",
         "label": "Blocking Route",
         "source": "app/instant-false/page.tsx (6:19) @ Module.generateMetadata
       > 6 |   await connection()
           |                   ^",
         "stack": [
           "Module.generateMetadata app/instant-false/page.tsx (6:19)",
         ],
       }
      `)
    })

    it('allows dynamic metadata when the body is also dynamic', async () => {
      const browser = await next.browser('/dynamic-body', { extraHTTPHeaders })
      await waitForValidation(await browser.url(), getCliOutput)

      await waitForNoErrorToast(browser)
    })

    it('reports dynamic metadata below a shared Suspense layout on hard load', async () => {
      const browser = await next.browser('/shared-layout', { extraHTTPHeaders })
      await waitForValidation(await browser.url(), getCliOutput)

      await expect(browser).toDisplayCollapsedRedbox(`
       {
         "description": "Next.js encountered uncached data in generateMetadata().",
         "environmentLabel": "Server",
         "label": "Blocking Route",
         "source": "app/shared-layout/layout.tsx (5:19) @ Module.generateMetadata
       > 5 |   await connection()
           |                   ^",
         "stack": [
           "Module.generateMetadata app/shared-layout/layout.tsx (5:19)",
         ],
       }
      `)
    })

    it('reports dynamic metadata below a shared Suspense layout on client navigation', async () => {
      const browser = await next.browser('/', { extraHTTPHeaders })
      await waitForValidation(await browser.url(), getCliOutput)
      await waitForNoErrorToast(browser)

      await browser.elementByCss('a[href="/shared-layout"]').click()
      await retry(async () => {
        expect(await browser.elementByCss('h1').text()).toBe('Shared layout')
      })
      await waitForValidation(await browser.url(), getCliOutput)

      await expect(browser).toDisplayCollapsedRedbox(`
       {
         "description": "Next.js encountered uncached data in generateMetadata().",
         "environmentLabel": "Server",
         "label": "Blocking Route",
         "source": "app/shared-layout/layout.tsx (5:19) @ Module.generateMetadata
       > 5 |   await connection()
           |                   ^",
         "stack": [
           "Module.generateMetadata app/shared-layout/layout.tsx (5:19)",
         ],
       }
      `)
    })
  })
})
