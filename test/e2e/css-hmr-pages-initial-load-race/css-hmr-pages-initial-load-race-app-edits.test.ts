import { nextTestSetup } from 'e2e-utils'
import { assertCssHmrStartupRecovery } from '../../lib/css-hmr-initial-load-race'
import {
  getRedboxDescription,
  retry,
  waitForNoRedbox,
  waitForRedbox,
} from 'next-test-utils'

// These cases edit the shared _app file and observe development HMR.
// @force-gate dev && turbopack
describe('css-hmr-pages-initial-load-race', () => {
  const { next } = nextTestSetup({ files: __dirname })

  it('observes replacement global CSS after ensuring another Page', async () => {
    const originalApp = await next.readFile('pages/_app.tsx')
    let documents = 0
    const browser = await next.browser('/', {
      async beforePageLoad(page) {
        await page.addInitScript(() => {
          // TODO(as-any): pre-existing cast, not yet reviewed
          // eslint-disable-next-line @next/internal/no-as-any
          ;(window as any).__appObserverDocument = crypto.randomUUID()
        })
        page.on('request', (request) => {
          if (
            request.isNavigationRequest() &&
            request.frame() === page.mainFrame()
          ) {
            documents++
          }
        })
      },
    })
    const documentId = await browser.eval('window.__appObserverDocument')
    try {
      await browser.elementByCss('#other').click()
      await retry(async () => {
        expect(new URL(await browser.url()).pathname).toBe('/other')
      })
      await browser.elementByCss('#counter').click()
      expect(await browser.elementByCss('#counter').text()).toBe('1')
      await next.patchFile(
        'pages/_app.tsx',
        originalApp.replace('original-app', 'edited-app')
      )
      await retry(async () => {
        expect(await browser.elementByCss('#app-label').text()).toBe(
          'edited-app'
        )
      })
      expect(await browser.elementByCss('#counter').text()).toBe('1')
      expect(await browser.eval('window.__appObserverDocument')).toBe(
        documentId
      )
      expect(documents).toBe(1)
      await next.patchFile(
        'pages/_app.tsx',
        originalApp
          .replace('original-app', 'edited-app')
          .replace('../global.css', '../replacement.css')
      )
      await retry(async () => {
        expect(await browser.elementByCss('#app-label').text()).toBe(
          'edited-app'
        )
      })
      // Removing one CSS dependency and adding another already triggers runtime
      // reloads without this observer. Check the new dependency is live, rather
      // than promising state preservation for that structural change.
      await retry(async () => {
        const hrefs = await browser.eval<string[]>(
          `Array.from(document.querySelectorAll('link[rel="stylesheet"]')).map((link) => link.getAttribute('href'))`
        )
        const css = (
          await Promise.all(
            hrefs.map(async (href) => (await next.fetch(href)).text())
          )
        ).join('\n')
        expect(css).toContain('.replacement-marker')
      })
      // No subscribed browser may detect this edit on behalf of the global
      // observer. Its changed CSS dependency must be watched before new HTML.
      await browser.close()
      await assertCssHmrStartupRecovery(next, '/other', 'replacement.css')
    } finally {
      await browser.close()
      await next.patchFile('pages/_app.tsx', originalApp)
    }
  })

  it('keeps global _app compile/runtime issues visible and recovers without a reload loop', async () => {
    const originalApp = await next.readFile('pages/_app.tsx')
    let documents = 0
    const browser = await next.browser('/', {
      async beforePageLoad(page) {
        page.on('request', (request) => {
          if (
            request.isNavigationRequest() &&
            request.frame() === page.mainFrame()
          ) {
            documents++
          }
        })
      },
    })
    try {
      await browser.elementByCss('#counter').click()
      await next.patchFile(
        'pages/_app.tsx',
        `${originalApp}\ninvalid syntax !\n`
      )
      await waitForRedbox(browser)
      // Another ensure must not let observer setup alone clear the global error.
      expect((await next.fetch('/other')).status).toBe(500)
      await waitForRedbox(browser)
      expect(documents).toBe(1)
      await next.patchFile('pages/_app.tsx', originalApp)
      await waitForNoRedbox(browser)
      expect(await browser.elementByCss('#counter').text()).toBe('1')
      expect(documents).toBe(1)
      await next.patchFile(
        'pages/_app.tsx',
        originalApp.replace(
          '  return (',
          "  throw new Error('global-app-runtime-error')\n  return ("
        )
      )
      await waitForRedbox(browser)
      expect(await getRedboxDescription(browser)).toContain(
        'global-app-runtime-error'
      )
      await next.patchFile('pages/_app.tsx', originalApp)
      await waitForNoRedbox(browser)
      expect(await browser.elementByCss('#app-label').text()).toBe(
        'original-app'
      )
      expect(documents).toBe(1)
      await browser.close()
      await assertCssHmrStartupRecovery(next, '/', 'global.css')
    } finally {
      await browser.close()
      await next.patchFile('pages/_app.tsx', originalApp)
    }
  })
})
