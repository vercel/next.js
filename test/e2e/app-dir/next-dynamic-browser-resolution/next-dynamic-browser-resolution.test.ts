import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

const BROWSER_TARGETS = {
  '#dual-impl': 'DUAL_IMPL_BROWSER_TARGET',
  '#dual-alias': 'DUAL_ALIAS_BROWSER_TARGET',
}
const DEFAULT_TARGETS = {
  '#dual-impl': 'DUAL_IMPL_DEFAULT_TARGET',
  '#dual-alias': 'DUAL_ALIAS_DEFAULT_TARGET',
}

describe('next-dynamic-browser-resolution', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  // Returns the content of every JavaScript file the HTML references, either as
  // a script or as a preload.
  async function getReferencedScripts(pathname: string) {
    const $ = await next.render$(pathname)
    const urls = new Set<string>()
    $('script[src]').each((_, el) => {
      urls.add($(el).attr('src')!)
    })
    $('link[href]').each((_, el) => {
      const href = $(el).attr('href')!
      if (href.split('?')[0].endsWith('.js')) {
        urls.add(href)
      }
    })
    return Promise.all(
      [...urls].map(async (url) => {
        const res = await next.fetch(url)
        return { url, content: await res.text() }
      })
    )
  }

  describe.each([
    { name: 'app router', ssr: '/ssr', noSsr: '/no-ssr' },
    { name: 'pages router', ssr: '/pages-ssr', noSsr: '/pages-no-ssr' },
  ])('$name', ({ ssr, noSsr }) => {
    it.each([noSsr, ssr])(
      'should render the browser targets in the browser for %s',
      async (pathname) => {
        const browser = await next.browser(pathname)
        for (const [selector, target] of Object.entries(BROWSER_TARGETS)) {
          await retry(async () => {
            expect(await browser.elementByCss(selector).text()).toBe(target)
          })
        }
      }
    )

    it('should execute the default targets when server rendering', async () => {
      const $ = await next.render$(ssr)
      for (const [selector, target] of Object.entries(DEFAULT_TARGETS)) {
        expect($(selector).attr('data-impl')).toBe(target)
      }
    })

    it('should not render the dynamic components on the server with ssr: false', async () => {
      const $ = await next.render$(noSsr)
      for (const selector of Object.keys(DEFAULT_TARGETS)) {
        expect($(selector).length).toBe(0)
      }
    })

    it('should preload the browser targets when server rendering', async () => {
      const scripts = await getReferencedScripts(ssr)
      for (const target of Object.values(BROWSER_TARGETS)) {
        expect(
          scripts.filter(({ content }) => content.includes(target)).length
        ).toBeGreaterThan(0)
      }
    })

    it.each([noSsr, ssr])(
      'should only send the browser targets to the browser for %s',
      async (pathname) => {
        const scripts = await getReferencedScripts(pathname)
        expect(scripts.length).toBeGreaterThan(0)
        const leaked = scripts
          .filter(({ content }) =>
            Object.values(DEFAULT_TARGETS).some((target) =>
              content.includes(target)
            )
          )
          .map(({ url }) => url)
        expect(leaked).toEqual([])
      }
    )
  })
})
