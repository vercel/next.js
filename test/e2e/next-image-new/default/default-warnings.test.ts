import { nextTestSetup } from 'e2e-utils'
import { waitForNoRedbox, retry } from 'next-test-utils'

// These image warnings are surfaced by the development server.
// @force-gate dev
describe('Image Component Default Tests', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    disableAutoSkewProtection: true,
  })

  it('should warn when using a very small image with placeholder=blur', async () => {
    const browser = await next.browser('/small-img-import')

    const warnings = (await browser.log()).map((log) => log.message).join('\n')
    await waitForNoRedbox(browser)
    expect(warnings).toMatch(
      /Image with src (.*)jpg(.*) is smaller than 40x40. Consider removing(.*)/gm
    )
  })

  it('should not warn when Image is child of p', async () => {
    const browser = await next.browser('/inside-paragraph')

    const warnings = (await browser.log()).map((log) => log.message).join('\n')
    await waitForNoRedbox(browser)
    expect(warnings).not.toMatch(/Expected server HTML to contain a matching/gm)
    expect(warnings).not.toMatch(/cannot appear as a descendant/gm)
  })

  it('should warn when preload prop is missing on LCP image', async () => {
    const browser = await next.browser('/preload-missing-warning')
    // Wait for image to load:
    await retry(async () => {
      const result = await browser.eval(
        `document.getElementById('responsive').naturalWidth`
      )
      expect(result).toBeGreaterThan(0)
    })
    await new Promise((r) => setTimeout(r, 1000))
    const warnings = (await browser.log()).map((log) => log.message).join('\n')
    await waitForNoRedbox(browser)
    expect(warnings).toMatch(
      /Image with src (.*)test(.*) was detected as the Largest Contentful Paint/gm
    )
  })

  it('should warn at most once even after state change', async () => {
    const browser = await next.browser('/warning-once')
    await browser.eval(`document.querySelector("footer").scrollIntoView()`)
    await browser.eval(`document.querySelector("button").click()`)
    await browser.eval(`document.querySelector("button").click()`)
    const count = await browser.eval(
      `document.querySelector("button").textContent`
    )
    expect(count).toBe('Count: 2')
    await retry(async () => {
      const result = await browser.eval(
        'document.getElementById("w").naturalWidth'
      )
      expect(result).toBeGreaterThan(0)
    })
    await new Promise((r) => setTimeout(r, 1000))
    const warnings = (await browser.log())
      .map((log) => log.message)
      .filter((log) => log.startsWith('Image with src'))
    expect(warnings[0]).toMatch(
      'Image with src "/test.png" was detected as the Largest Contentful Paint (LCP).'
    )
    expect(warnings.length).toBe(1)
  })
})
