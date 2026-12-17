import { nextTestSetup } from 'e2e-utils'

describe('app dir - default error page UI', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
  })

  it('should render client error page with correct UI elements', async () => {
    const browser = await next.browser('/trigger-error')

    // Trigger a client-side error
    await browser.elementByCss('#trigger-error').click()

    // Skip UI checks in dev mode (redbox overlay covers the error page)
    if (isNextDev) {
      await expect(browser).toDisplayRedbox(`
       {
         "description": "Test client error",
         "environmentLabel": null,
         "label": "Runtime Error",
         "source": "app/trigger-error/page.js (9:11) @ TriggerErrorPage
       >  9 |     throw new Error('Test client error')
            |           ^",
         "stack": [
           "TriggerErrorPage app/trigger-error/page.js (9:11)",
         ],
       }
      `)
      return
    }

    // In production mode, verify the client error page UI elements

    expect(await browser.eval('document.title')).toBe(
      'Application error: This page couldn\u2019t load'
    )
    expect(
      await browser.elementByCss('meta[name="robots"]').getAttribute('content')
    ).toBe('noindex')

    // Check the error title
    const title = await browser.elementByCss('main[role="alert"] h1')
    expect(await title.text()).toBe('This page couldn\u2019t load')

    expect(await browser.elementByCss('button[type="submit"]').text()).toBe(
      'Reload page'
    )
    expect(await browser.elementByCss('button[type="button"]').text()).toBe(
      'Go back'
    )
  })

  it('should reload the page when Reload page button is clicked', async () => {
    const browser = await next.browser('/trigger-error')

    // Trigger a client-side error
    await browser.elementByCss('#trigger-error').click()

    // Skip in dev mode (redbox overlay)
    if (isNextDev) {
      return
    }

    // Get the current URL
    const urlBefore = await browser.url()

    // Click the Reload page button
    await browser.elementByCss('button[type="submit"]').click()

    // Wait for page to reload (should be back to the trigger-error page)
    await browser.waitForElementByCss('#trigger-error')

    // Verify we're on the same page
    const urlAfter = await browser.url()
    expect(urlAfter).toBe(urlBefore)

    // Verify the page content is showing (not the error)
    const pageTitle = await browser.elementByCss('h1')
    expect(await pageTitle.text()).toBe('Trigger Error Page')
  })

  it('should display server error page with Error reference', async () => {
    const browser = await next.browser('/server-error')

    // Skip in dev mode (redbox overlay)
    if (isNextDev) {
      await expect(browser).toDisplayRedbox(`
       {
         "description": "Test server error",
         "environmentLabel": "Server",
         "label": "Runtime Error",
         "source": "app/server-error/page.js (6:9) @ ServerErrorContent
       > 6 |   throw new Error('Test server error')
           |         ^",
         "stack": [
           "ServerErrorContent app/server-error/page.js (6:9)",
         ],
       }
      `)
      return
    }

    // In production mode, verify the server error page
    const html = await browser.eval('document.documentElement.innerHTML')

    const buttons = await browser.elementsByCss('button')
    expect(buttons.length).toBe(1)
    expect(await buttons[0].innerText()).toBe('Reload page')

    expect(await browser.eval('document.title')).toBe(
      '500: This page couldn\u2019t load'
    )
    expect(
      await browser.elementByCss('meta[name="robots"]').getAttribute('content')
    ).toBe('noindex')
    const metaDigest = await browser
      .elementByCss('meta[name="next-error-digest"]')
      .getAttribute('content')
    expect(metaDigest).toMatch(/^\w+$/)
    expect(html).toContain(`ERROR ${metaDigest}`)
    expect(await browser.elementByCss('main[role="alert"] h1').text()).toBe(
      'This page couldn\u2019t load'
    )
  })
})
