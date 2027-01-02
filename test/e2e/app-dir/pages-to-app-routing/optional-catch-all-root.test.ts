import { join } from 'path'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// A pages optional catch-all (`[[...slug]]`) owns `/` by absorbing zero
// segments, but a root-level dynamic app route (`app/[lang]`) does not own `/`
// (it requires one segment). Navigating to `/` from a Pages Router page must
// therefore stay a client-side navigation and must not hard-navigate to the App
// Router. The page renders correctly either way (the server owns `/`), so the
// hard navigation is detected from the document request rather than the
// rendered text.
describe('pages-to-app-routing with a pages optional catch-all owning the root', () => {
  const { next, isNextDev } = nextTestSetup({
    files: join(
      __dirname,
      'fixtures',
      'cross-router-shadowing-optional-catch-all'
    ),
  })

  // Production only: in dev, navigating to the optional catch-all index `/`
  // always hard-navigates because its data response 404s and the Pages Router
  // falls back to a full reload, which would mask what this test verifies. That
  // dev-only 404 is a separate pre-existing issue.
  const skipInDev = isNextDev ? it.skip : it

  skipInDev(
    'should client-navigate to the root without a hard navigation',
    async () => {
      // A two-segment path no app route matches, so it is owned by the pages
      // optional catch-all (a one-segment path like `/start` would be the app
      // `/[lang]` route instead).
      const browser = await next.browser('/start/here')
      // eslint-disable-next-line jest/no-standalone-expect
      expect(await browser.elementByCss('#page-title').text()).toBe(
        'Pages Optional Catchall: start/here'
      )

      let didHardNavigateToRoot = false
      browser.on('request', (req) => {
        if (req.isNavigationRequest() && new URL(req.url()).pathname === '/') {
          didHardNavigateToRoot = true
        }
      })

      await browser.elementByCss('#to-home-link').click()

      await retry(async () => {
        expect(await browser.elementByCss('#page-title').text()).toBe(
          'Pages Home'
        )
      }, 15000)

      // eslint-disable-next-line jest/no-standalone-expect
      expect(didHardNavigateToRoot).toBe(false)
    }
  )
})
