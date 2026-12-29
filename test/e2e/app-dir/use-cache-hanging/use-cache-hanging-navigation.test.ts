import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import stripAnsi from 'strip-ansi'
import { expectedTimeoutErrorMessage } from '../use-cache-hanging-timeout-message'

// Client navigation diagnostics only run against the dev server.
// @force-gate dev
describe('use-cache-hanging', () => {
  const { next } = nextTestSetup({ files: __dirname })

  describe('when navigating to the static page', () => {
    it('should show an error toast after a timeout', async () => {
      const outputIndex = next.cliOutput.length
      const browser = await next.browser('/')

      await browser.elementByCss('a[href="/static"]').click()

      await retry(() => {
        const cliOutput = stripAnsi(next.cliOutput.slice(outputIndex))

        expect(cliOutput)
          .toContain(`Error: ${expectedTimeoutErrorMessage('/static')}
    at getCachedData (app/static/page.tsx:1:1)`)
      }, 20_000)

      await expect(browser).toDisplayCollapsedRedbox(`
         {
           "description": "Route "/static": A \`"use cache"\` function took too long during prerendering. The most common cause is passing unresolved request-specific arguments, such as \`params\` or \`searchParams\`, into the cached function. Resolve the data before calling the function and pass only the values you need.
         Learn more: https://nextjs.org/docs/messages/next-request-in-use-cache",
           "environmentLabel": "Server",
           "label": "Console Error",
           "source": "app/static/page.tsx (1:1) @ getCachedData
         > 1 | async function getCachedData(): Promise<string> {
             | ^",
           "stack": [
             "getCachedData app/static/page.tsx (1:1)",
             "Cached app/static/page.tsx (15:24)",
             "Page app/static/page.tsx (24:10)",
           ],
         }
        `)
    })
  })

  describe('when navigating to the runtime page', () => {
    it('should show an error toast after a timeout', async () => {
      const outputIndex = next.cliOutput.length
      const browser = await next.browser('/')

      await browser.elementByCss('a[href="/runtime"]').click()

      await retry(() => {
        const cliOutput = stripAnsi(next.cliOutput.slice(outputIndex))

        expect(cliOutput)
          .toContain(`Error: ${expectedTimeoutErrorMessage('/runtime')}
    at getCachedData (app/runtime/page.tsx:4:1)`)
      }, 20_000)

      await expect(browser).toDisplayCollapsedRedbox(`
         {
           "description": "Route "/runtime": A \`"use cache"\` function took too long during prerendering. The most common cause is passing unresolved request-specific arguments, such as \`params\` or \`searchParams\`, into the cached function. Resolve the data before calling the function and pass only the values you need.
         Learn more: https://nextjs.org/docs/messages/next-request-in-use-cache",
           "environmentLabel": "Server",
           "label": "Console Error",
           "source": "app/runtime/page.tsx (4:1) @ getCachedData
         > 4 | async function getCachedData(): Promise<string> {
             | ^",
           "stack": [
             "getCachedData app/runtime/page.tsx (4:1)",
             "Cached app/runtime/page.tsx (18:24)",
             "Page app/runtime/page.tsx (35:7)",
           ],
         }
        `)
    })
  })
})
