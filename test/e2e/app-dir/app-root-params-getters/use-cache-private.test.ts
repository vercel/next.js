import { nextTestSetup } from 'e2e-utils'
import { join } from 'path'
import { waitForNoRedbox } from 'next-test-utils'

describe('app-root-param-getters - private cache', () => {
  const { next, isNextDev } = nextTestSetup({
    files: join(__dirname, 'fixtures', 'use-cache-private'),
  })

  if (isNextDev) {
    it('should allow using root params within a "use cache: private" - dev', async () => {
      const browser = await next.browser('/en/us/use-cache-private')

      await waitForNoRedbox(browser)
      expect(await browser.elementById('param').text()).toBe('en us')

      // A different set of root params must produce a separate entry. Since
      // private caches are persisted in dev, this confirms the entry is keyed
      // by root params and isn't reused for a different `[lang]/[locale]`.
      await browser.loadPage(next.url + '/es/es/use-cache-private')
      await waitForNoRedbox(browser)
      expect(await browser.elementById('param').text()).toBe('es es')
    })
  } else {
    it('should allow using root params within a "use cache: private" - start', async () => {
      const browser = await next.browser('/en/us/use-cache-private')
      expect(await browser.elementById('param').text()).toBe('en us')
    })
  }
})
