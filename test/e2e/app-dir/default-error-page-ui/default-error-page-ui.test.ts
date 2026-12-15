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

    // Check semantic landmark and head metadata for client errors
    expect(await browser.eval('document.title')).toBe(
      'Application error: This page couldn\u2019t load'
    )
    expect(
      await browser
        .elementByCss('meta[name="viewport"]')
        .getAttribute('content')
    ).toBe('width=device-width, initial-scale=1')
    expect(
      await browser.elementByCss('meta[name="robots"]').getAttribute('content')
    ).toBe('noindex')
    expect(
      await browser
        .elementByCss('meta[name="next-error"]')
        .getAttribute('content')
    ).toBe('client-error')
    expect(
      await browser.eval(
        'document.querySelector(\'meta[name="next-error-digest"]\')'
      )
    ).toBeNull()

    // Check the error title inside <main role="alert">
    const title = await browser.elementByCss('main[role="alert"] h1')
    expect(await title.text()).toBe('This page couldn\u2019t load')

    // Check the "Reload page" and "Go back" pill buttons exist for client errors
    const buttons = await browser.elementsByCss('button')
    expect(await buttons[0].innerText()).toBe('Reload page')
    expect(await buttons[1].innerText()).toBe('Go back')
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
    await browser.elementByCss('button').click()

    // Wait for page to reload (should be back to the trigger-error page)
    await browser.waitForElementByCss('#trigger-error')

    // Verify we're on the same page
    const urlAfter = await browser.url()
    expect(urlAfter).toBe(urlBefore)

    // Verify the page content is showing (not the error)
    const pageTitle = await browser.elementByCss('h1')
    expect(await pageTitle.text()).toBe('Trigger Error Page')
  })

  it('should have proper styling in the default error page', async () => {
    const browser = await next.browser('/trigger-error')

    // Trigger a client-side error
    await browser.elementByCss('#trigger-error').click()

    // Skip in dev mode
    if (isNextDev) {
      return
    }

    // Check that the title has neutral dark color (not red)
    const title = await browser.elementByCss('h1')
    const titleColor = await title.getComputedCss('color')
    // In light mode: #000 = rgb(0, 0, 0)
    expect(titleColor).toBe('rgb(0, 0, 0)')

    // Check that the primary button has dark background
    const button = await browser.elementByCss('button')
    const buttonBg = await button.getComputedCss('background-color')
    // Dark = rgb(23, 23, 23) (#171717)
    expect(buttonBg).toContain('23')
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

    // Server errors show "This page couldn\u2019t load" and a single "Reload page" button
    expect(html).toContain('This page couldn\u2019t load')
    const buttons = await browser.elementsByCss('button')
    expect(buttons.length).toBe(1)
    expect(await buttons[0].innerText()).toBe('Reload page')

    // Server errors show "ERROR" with digest
    expect(html).toMatch(/ERROR \w+/)

    // Verify structured agent metadata and semantics on hydrated server error page
    expect(await browser.eval('document.title')).toBe(
      '500: This page couldn\u2019t load'
    )
    expect(
      await browser.elementByCss('meta[name="robots"]').getAttribute('content')
    ).toBe('noindex')
    expect(
      await browser
        .elementByCss('meta[name="next-error"]')
        .getAttribute('content')
    ).toBe('server-error')
    const metaDigest = await browser
      .elementByCss('meta[name="next-error-digest"]')
      .getAttribute('content')
    expect(metaDigest).toMatch(/^\w+$/)
    expect(html).toContain(`ERROR ${metaDigest}`)
    expect(await browser.elementByCss('main[role="alert"] h1').text()).toBe(
      'This page couldn\u2019t load'
    )
  })

  it('should have centered text and pill buttons in error page', async () => {
    const browser = await next.browser('/trigger-error')

    await browser.elementByCss('#trigger-error').click()

    if (isNextDev) {
      return
    }

    // Check that the h1 has centered text alignment
    const title = await browser.elementByCss('h1')
    const textAlign = await title.getComputedCss('text-align')
    expect(textAlign).toBe('center')

    // Check pill button radius
    const button = await browser.elementByCss('button')
    const borderRadius = await button.getComputedCss('border-radius')
    expect(borderRadius).toBe('9999px')
  })
})
