import { nextTestSetup } from 'e2e-utils'
import {
  waitForRedbox,
  waitForNoRedbox,
  getRedboxHeader,
  retry,
} from 'next-test-utils'

// These validation errors are surfaced by the development server.
// @force-gate dev
describe('Image Component Default Tests', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    disableAutoSkewProtection: true,
  })

  it('should show error when string src and placeholder=blur and blurDataURL is missing', async () => {
    const browser = await next.browser('/invalid-placeholder-blur')

    await waitForRedbox(browser)
    expect(await getRedboxHeader(browser)).toContain(
      `Image with src "/test.png" has "placeholder='blur'" property but is missing the "blurDataURL" property.`
    )
  })

  it('should show error when invalid width prop', async () => {
    const browser = await next.browser('/invalid-width')

    await waitForRedbox(browser)
    expect(await getRedboxHeader(browser)).toContain(
      `Image with src "/test.jpg" has invalid "width" property. Expected a numeric value in pixels but received "100%".`
    )
  })

  it('should show error when invalid Infinity width prop', async () => {
    const browser = await next.browser('/invalid-Infinity-width')

    await waitForRedbox(browser)
    expect(await getRedboxHeader(browser)).toContain(
      `Image with src "/test.jpg" has invalid "width" property. Expected a numeric value in pixels but received "Infinity".`
    )
  })

  it('should show error when invalid height prop', async () => {
    const browser = await next.browser('/invalid-height')

    await waitForRedbox(browser)
    expect(await getRedboxHeader(browser)).toContain(
      `Image with src "/test.jpg" has invalid "height" property. Expected a numeric value in pixels but received "50vh".`
    )
  })

  it('should show missing alt error', async () => {
    const browser = await next.browser('/missing-alt')

    await waitForNoRedbox(browser)

    await retry(async () => {
      expect(
        (await browser.log()).map((log) => log.message).join('\n')
      ).toMatch(/Image is missing required "alt" property/gm)
    })
  })

  it('should show error when missing width prop', async () => {
    const browser = await next.browser('/missing-width')

    await waitForRedbox(browser)
    expect(await getRedboxHeader(browser)).toContain(
      `Image with src "/test.jpg" is missing required "width" property.`
    )
  })

  it('should show error when missing height prop', async () => {
    const browser = await next.browser('/missing-height')

    await waitForRedbox(browser)
    expect(await getRedboxHeader(browser)).toContain(
      `Image with src "/test.jpg" is missing required "height" property.`
    )
  })

  it('should show error when width prop on fill image', async () => {
    const browser = await next.browser('/invalid-fill-width')

    await waitForRedbox(browser)
    expect(await getRedboxHeader(browser)).toContain(
      `Image with src "/wide.png" has both "width" and "fill" properties.`
    )
  })

  it('should show error when CSS position changed on fill image', async () => {
    const browser = await next.browser('/invalid-fill-position')

    await waitForRedbox(browser)
    expect(await getRedboxHeader(browser)).toContain(
      `Image with src "/wide.png" has both "fill" and "style.position" properties. Images with "fill" always use position absolute - it cannot be modified.`
    )
  })

  it('should show error when static import and placeholder=blur and blurDataUrl is missing', async () => {
    const browser = await next.browser('/invalid-placeholder-blur-static')

    await waitForRedbox(browser)
    expect(await getRedboxHeader(browser)).toMatch(
      /Image with src "(.*)bmp" has "placeholder='blur'" property but is missing the "blurDataURL" property/
    )
  })
})
