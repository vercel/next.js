import { nextTestSetup } from 'e2e-utils'
import { registerRuntimeTests, registerEdgeTests } from '../basic-utils'

// @force-gate !deploy
describe('app dir - not-found - basic', () => {
  const fixture = nextTestSetup({
    files: __dirname,
  })
  const { next, isNextDev, isNextStart, skipped } = fixture

  if (skipped) {
    return
  }

  it("should propagate notFound errors past a segment's error boundary", async () => {
    let browser = await next.browser('/error-boundary')
    await browser.elementByCss('button').click()
    expect(await browser.elementByCss('h1').text()).toBe('Root Not Found')

    browser = await next.browser('/error-boundary/nested/nested-2')
    await browser.elementByCss('button').click()
    expect(await browser.elementByCss('h1').text()).toBe(
      'Not Found (error-boundary/nested)'
    )

    browser = await next.browser('/error-boundary/nested/trigger-not-found')
    expect(await browser.elementByCss('h1').text()).toBe(
      'Not Found (error-boundary/nested)'
    )
  })

  it('should return 404 status code for custom not-found page', async () => {
    const res = await next.fetch('/_not-found')
    expect(res.status).toBe(404)
  })

  it('should server render the nearest not-found boundary inside its layout', async () => {
    const markup = (html: string) =>
      html.replace(/<script\b[\s\S]*?<\/script>/g, '')

    const root = await next.fetch('/shell-not-found')
    expect(root.status).toBe(404)
    expect(markup(await root.text())).toContain('Root Not Found')

    const nested = await next.fetch('/error-boundary/nested/trigger-not-found')
    expect(nested.status).toBe(404)
    const nestedMarkup = markup(await nested.text())
    expect(nestedMarkup).toContain('Not Found (error-boundary/nested)')
    expect(nestedMarkup).toContain('Navbar')
  })

  if (isNextStart) {
    it('should include not found client reference manifest in the file trace', async () => {
      const fileTrace = JSON.parse(
        await next.readFile('.next/server/app/_not-found/page.js.nft.json')
      )

      const isTraced = fileTrace.files.some((filePath) =>
        filePath.includes('page_client-reference-manifest.js')
      )

      expect(isTraced).toBe(true)
    })

    it('should not output /404 in tree view logs', async () => {
      const output = await next.cliOutput
      expect(output).not.toContain('○ /404')
    })

    it('should use root not-found content for 404 html', async () => {
      // static /404 page will use /_not-found content
      const page404 = await next.readFile('.next/server/pages/404.html')
      expect(page404).toContain('Root Not Found')
    })
  }

  describe('with default runtime', () => {
    registerRuntimeTests(fixture, false)
  })

  if (!isNextDev) {
    registerEdgeTests(fixture)
  }
})
