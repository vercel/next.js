import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('client-process-polyfill', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  async function getClientJs(pathname: string) {
    const $ = await next.render$(pathname)
    const urls = $('script[src]')
      .toArray()
      // Modern browsers don't load the legacy polyfills.
      .filter((el) => $(el).attr('nomodule') === undefined)
      .map((el) => $(el).attr('src'))
    expect(urls).not.toBeEmpty()

    const scripts = await Promise.all(
      urls.map(async (url) => {
        const res = await next.fetch(url)
        expect(res.status).toBe(200)
        return res.text()
      })
    )
    return scripts.join('\n')
  }

  // An error message in the `process` polyfill, which minifiers keep.
  const POLYFILL_MARKER = 'process.binding is not supported'

  it('should not include the process polyfill when only React and Next.js are used', async () => {
    expect(await getClientJs('/')).not.toContain(POLYFILL_MARKER)
  })

  it('should include the process polyfill when user code needs it', async () => {
    expect(await getClientJs('/uses-process')).toContain(POLYFILL_MARKER)

    const browser = await next.browser('/uses-process')
    await retry(async () => {
      expect(await browser.elementById('title').text()).toBe('browser')
    })
  })
})
