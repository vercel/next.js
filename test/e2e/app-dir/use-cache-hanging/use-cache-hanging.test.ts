import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import stripAnsi from 'strip-ansi'

const timeoutErrorMessage =
  'A `"use cache"` function took too long during prerendering. The most common cause is passing unresolved request-specific arguments, such as `params` or `searchParams`, into the cached function. Resolve the data before calling the function and pass only the values you need.\nLearn more: https://nextjs.org/docs/messages/next-request-in-use-cache'

function expectedTimeoutErrorMessage(route: string) {
  return `Route "${route}": ${timeoutErrorMessage}`
}

describe('use-cache-hanging', () => {
  const { next, isNextDev, isTurbopack, isNextDeploy } = nextTestSetup({
    files: __dirname,
    skipStart: process.env.NEXT_TEST_MODE !== 'dev',
  })

  if (isNextDev) {
    describe('when a "use cache" fill hangs in the static stage', () => {
      it('should show an error after a timeout', async () => {
        const outputIndex = next.cliOutput.length
        const browser = await next.browser('/static')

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

        const cliOutput = stripAnsi(next.cliOutput.slice(outputIndex))

        expect(cliOutput)
          .toContain(`Error: ${expectedTimeoutErrorMessage('/static')}
    at getCachedData (app/static/page.tsx:1:1)`)
      })
    })

    describe('when a "use cache" fill hangs in the runtime stage', () => {
      it('should show an error after a timeout', async () => {
        const outputIndex = next.cliOutput.length
        const browser = await next.browser('/runtime')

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

        const cliOutput = stripAnsi(next.cliOutput.slice(outputIndex))

        expect(cliOutput)
          .toContain(`Error: ${expectedTimeoutErrorMessage('/runtime')}
    at getCachedData (app/runtime/page.tsx:4:1)`)
      })
    })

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

    describe('when a "use cache" performs long-running I/O in the dynamic stage', () => {
      it('should not time out', async () => {
        const outputIndex = next.cliOutput.length
        const browser = await next.browser('/dynamic')

        await expect(browser.elementByCss('#cached').text()).resolves.toBe(
          'cached'
        )

        const cliOutput = stripAnsi(next.cliOutput.slice(outputIndex))

        expect(cliOutput).not.toContain(timeoutErrorMessage)
      })
    })
    it('allows a slow cache fill after resuming from a short-stale cache', async () => {
      // Warm only the first cache so the page suspends until Dynamic_cache
      // before reading the second, cold cache.
      const warm = await next.fetch('/dynamic-cache/warm')
      expect(await warm.text()).toBe('short stale')

      const outputIndex = next.cliOutput.length
      const browser = await next.browser('/dynamic-cache')
      await expect(browser.elementByCss('#cached').text()).resolves.toBe(
        'short stale: slow value'
      )

      expect(next.cliOutput.slice(outputIndex)).not.toContain(
        timeoutErrorMessage
      )
    })
  } else {
    describe('when a "use cache" fill hangs during prerendering', () => {
      it('should fail the build with a timeout error', async () => {
        await expect(next.start()).rejects.toThrow()

        if (isTurbopack) {
          const expected = `Error: ${expectedTimeoutErrorMessage('/static')}
    at <unknown> (app/static/page.tsx:1:1)`
          // Vercel removes indentation from build log lines.
          const normalize = (output: string) =>
            isNextDeploy ? output.replace(/^[ \t]+/gm, '') : output
          expect(normalize(next.cliOutput)).toContain(normalize(expected))
        } else {
          // Webpack production builds don't have source maps by default.
          expect(next.cliOutput).toContain(
            expectedTimeoutErrorMessage('/static')
          )
        }
      }, 240_000)
    })
  }
})
