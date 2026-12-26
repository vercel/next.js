import { nextTestSetup } from 'e2e-utils'
import { waitForNoRedbox } from 'next-test-utils'

// @force-gate !deploy
describe('app dir - not found with default 404 page', () => {
  const { next, isNextDev, skipped } = nextTestSetup({
    files: __dirname,
  })

  if (skipped) {
    return
  }

  it('should error on client notFound from root layout in browser', async () => {
    const browser = await next.browser('/')

    await browser.elementByCss('#trigger-not-found').click()

    if (isNextDev) {
      // TODO: Either allow or include original stack
      await expect(browser).toDisplayRedbox(`
       {
         "description": "notFound() is not allowed to use in root layout",
         "environmentLabel": null,
         "label": "Runtime Error",
         "source": null,
         "stack": [],
       }
      `)
    }
  })

  it('should render default 404 with root layout for non-existent page', async () => {
    const browser = await next.browser('/non-existent')
    await browser.waitForElementByCss('.next-error-h1')
    expect(await browser.elementByCss('.next-error-h1').text()).toBe('404')
    expect(await browser.elementByCss('html').getAttribute('class')).toBe(
      'root-layout-html'
    )
  })

  it('should return 404 status code for default not-found page', async () => {
    const res = await next.fetch('/_not-found')
    expect(res.status).toBe(404)
  })

  it('should error on server notFound from root layout on server-side', async () => {
    const browser = await next.browser('/?root-not-found=1')

    if (isNextDev) {
      // TODO: Either allow or include original stack
      await expect(browser).toDisplayRedbox(`
       {
         "description": "notFound() is not allowed to use in root layout",
         "environmentLabel": null,
         "label": "Runtime Error",
         "source": null,
         "stack": [],
       }
      `)
    }
  })

  it('should be able to navigate to page calling not-found', async () => {
    const browser = await next.browser('/')

    await browser.elementByCss('#navigate-not-found').click()
    await browser.waitForElementByCss('.next-error-h1')

    expect(await browser.elementByCss('h1').text()).toBe('404')
    expect(await browser.elementByCss('h2').text()).toBe(
      'This page could not be found.'
    )
  })

  it('should be able to navigate to page with calling not-found in metadata', async () => {
    const browser = await next.browser('/')

    await browser.elementByCss('#metadata-layout-not-found').click()
    await browser.waitForElementByCss('.next-error-h1')

    expect(await browser.elementByCss('h1').text()).toBe('404')
    expect(await browser.elementByCss('h2').text()).toBe(
      'This page could not be found.'
    )
  })

  it('should render default not found for group routes if not found is not defined', async () => {
    const browser = await next.browser('/group-dynamic/123')
    expect(await browser.elementByCss('#page').text()).toBe(
      'group-dynamic [id]'
    )

    await browser.loadPage(next.url + '/group-dynamic/404')
    await waitForNoRedbox(browser)
    await browser.waitForElementByCss('.group-root-layout')
    expect(await browser.elementByCss('.next-error-h1').text()).toBe('404')
  })

  it('should not leak the default 404 styles into the page navigated back to', async () => {
    const browser = await next.browser('/')

    await browser.elementByCss('#navigate-not-found').click()
    await browser.waitForElementByCss('.next-error-h1')

    // Go back home. The router may keep the past page offscreen, but its
    // stylesheet must stop applying — it recolors the body globally, so a
    // leaked <style> would repaint the home page (#103767).
    await browser.back()
    await browser.waitForElementByCss('#navigate-not-found')

    const leakedStyles = await browser.execute(
      () =>
        Array.from(document.querySelectorAll('style')).filter((s) =>
          (s.textContent || '').includes('next-error-h1')
        ).length
    )
    expect(leakedStyles).toBe(0)
  })
})
