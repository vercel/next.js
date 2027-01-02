import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// In webpack/rspack dev, on-demand-entry-handler resolves app/not-found
// directly without a fallback root layout when no app/layout exists.
// @force-gate !dev || turbopack
describe('app dir - not-found - multi-root-layout', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('should reload across root not-found and grouped layout', async () => {
    const browser = await next.browser('/missing')
    expect(await browser.elementByCss('h1').text()).toBe('Root Not Found')
    expect(
      await browser.elementByCss('html').getAttribute('data-root-layout')
    ).toBeNull()

    // Leaving the fallback root layout for a grouped root layout must reload.
    await browser.eval('window.__notFoundMarker = true')
    await browser.elementByCss('#go-group-a').click()

    await retry(async () => {
      expect(await browser.elementByCss('h1').text()).toBe('Group A')
    }, 30_000)
    expect(
      await browser.elementByCss('html').getAttribute('data-root-layout')
    ).toBe('group-a')
    expect(await browser.eval('window.__notFoundMarker')).toBeUndefined()

    // Navigating from a grouped root layout to an unmatched URL must reload.
    await browser.eval('window.__groupAMarker = true')
    await browser.elementByCss('#go-missing').click()

    await retry(async () => {
      expect(await browser.elementByCss('h1').text()).toBe('Root Not Found')
    }, 30_000)
    expect(
      await browser.elementByCss('html').getAttribute('data-root-layout')
    ).toBeNull()
    expect(await browser.eval('window.__groupAMarker')).toBeUndefined()
  })
})
