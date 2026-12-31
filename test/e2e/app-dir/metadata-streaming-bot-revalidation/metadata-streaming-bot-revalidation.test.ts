import { isNextDev, nextTestSetup } from 'e2e-utils'
import { waitFor } from 'next-test-utils'

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36'
// Part of the default `htmlLimitedBots` list.
const HTML_LIMITED_BOT_UA =
  'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)'

// The streaming metadata outlet renders an empty Suspense boundary after the
// page content. Its markers must be in every shell served to browsers.
const METADATA_OUTLET_MARKERS = '</main><!--$--><!--/$-->'

;(isNextDev ? describe.skip : describe)(
  'metadata streaming: stale shell and HTML-limited bot navigations',
  () => {
    const { next } = nextTestSetup({
      files: __dirname,
      skipDeployment: true,
    })

    it('keeps the metadata outlet boundary in the shell', async () => {
      const initial = await next.render('/', undefined, {
        headers: { 'user-agent': BROWSER_UA },
      })
      expect(initial).toContain(METADATA_OUTLET_MARKERS)

      // Let the shell go stale, then send a navigation (RSC) request from an
      // HTML-limited bot. The bot bypasses the shared shell, so it must not
      // regenerate it with its blocking metadata.
      await waitFor(3000)
      const res = await next.fetch('/?_rsc', {
        headers: { 'user-agent': HTML_LIMITED_BOT_UA, rsc: '1' },
      })
      expect(res.status).toBe(200)
      await res.text()
      await waitFor(1000)

      // The shell served to a browser must still match its RSC payload.
      const html = await next.render('/', undefined, {
        headers: { 'user-agent': BROWSER_UA },
      })
      expect(html).toContain(METADATA_OUTLET_MARKERS)
    })
  }
)
