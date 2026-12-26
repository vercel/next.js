import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import type { Page } from 'playwright'

// Serve a stub for Google's tag scripts instead of hitting googletagmanager.com.
// These tests cover what @next/third-parties renders and pushes to the
// dataLayer, not Google's CDN. Google's response for the fake IDs used here
// has flipped between a 200 script and a 404 HTML page, and Chrome blocks the
// 404 page (net::ERR_BLOCKED_BY_ORB), so the real script never runs.
// The stub registers the container the same way the real script does, so
// waiting for `window.google_tag_manager[id]` still proves the script loaded.
async function stubGoogleTagScripts(page: Page) {
  await page.route('https://www.googletagmanager.com/**', async (route) => {
    const id = new URL(route.request().url()).searchParams.get('id')
    await route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: `window.google_tag_manager = window.google_tag_manager || {}; window.google_tag_manager[${JSON.stringify(
        id
      )}] = {};`,
    })
  })
}

describe('@next/third-parties basic usage', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    dependencies: {
      '@next/third-parties': 'workspace:*',
    },
  })

  it('renders YoutubeEmbed', async () => {
    const $ = await next.render$('/youtube-embed')

    const baseContainer = $('[data-ntpc="YouTubeEmbed"]')
    const youtubeContainer = $('lite-youtube')
    expect(baseContainer.length).toBe(1)
    expect(youtubeContainer.length).toBe(1)
  })

  it('renders GoogleMapsEmbed', async () => {
    const $ = await next.render$('/google-maps-embed')

    const baseContainer = $('[data-ntpc="GoogleMapsEmbed"]')

    const mapContainer = $(
      '[src^="https://www.google.com/maps/embed/v1/place?key=XYZ"]'
    )
    expect(baseContainer.length).toBe(2)
    expect(mapContainer.length).toBe(1)

    const directions = $('iframe#maps-directions')
    const url = new URL(directions.attr('src')!)
    expect(url.pathname).toBe('/maps/embed/v1/directions')
    expect(url.searchParams.get('key')).toBe('XYZ')
    expect(url.searchParams.get('origin')).toBe('Brooklyn Bridge & Park')
    expect(url.searchParams.get('destination')).toBe('Café + Bakery #2')
    expect(url.searchParams.get('language')).toBe('fr')
    expect(directions.attr('origin')).toBeUndefined()
    expect(directions.attr('destination')).toBeUndefined()
  })

  it('renders GTM', async () => {
    const browser = await next.browser('/gtm', {
      beforePageLoad: stubGoogleTagScripts,
    })

    await browser.waitForElementByCss('script#_next-gtm')
    await browser.elementByCss('script#_next-gtm-init')
    await browser.elementByCss(
      'script[src^="https://www.googletagmanager.com/gtm.js?id=GTM-XYZ"]'
    )
    await retry(async () => {
      expect(
        await browser.eval('!!window.google_tag_manager?.["GTM-XYZ"]')
      ).toBe(true)
    })

    const dataLayer = await browser.eval('window.dataLayer')
    expect(dataLayer).toContainEqual(
      expect.objectContaining({
        event: 'gtm.js',
        'gtm.start': expect.any(Number),
      })
    )

    await browser.elementByCss('#gtm-send').click()

    const dataLayer2 = await browser.eval('window.dataLayer')
    expect(dataLayer2).toContainEqual(
      expect.objectContaining({ event: 'buttonClicked', value: 'xyz' })
    )
  })

  it('renders GA', async () => {
    const browser = await next.browser('/ga', {
      beforePageLoad: stubGoogleTagScripts,
    })

    await browser.waitForElementByCss('script#_next-ga')
    await browser.elementByCss('script#_next-ga-init')
    await browser.elementByCss(
      'script[src^="https://www.googletagmanager.com/gtag/js?id=GA-XYZ"]'
    )
    await retry(async () => {
      expect(
        await browser.eval('!!window.google_tag_manager?.["GA-XYZ"]')
      ).toBe(true)
    })

    const dataLayer = await browser.eval('window.dataLayer')
    expect(dataLayer).toContainEqual(expect.objectContaining({ 0: 'js' }))
    expect(dataLayer).toContainEqual(
      expect.objectContaining({ 0: 'config', 1: 'GA-XYZ' })
    )

    await browser.elementByCss('#ga-send').click()

    const dataLayer2 = await browser.eval('window.dataLayer')
    expect(dataLayer2).toContainEqual(
      expect.objectContaining({
        0: expect.objectContaining({ event: 'buttonClicked', value: 'xyz' }),
      })
    )
  })
})
