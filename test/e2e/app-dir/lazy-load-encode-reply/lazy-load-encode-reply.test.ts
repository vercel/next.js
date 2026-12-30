import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('lazy-load-encode-reply', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
  })

  async function getInitialScriptContents(route: string) {
    const $ = await next.render$(route)
    const srcs = new Set<string>()
    $('script[src]').each((_, el) => {
      const src = $(el).attr('src')
      if (src && src.startsWith('/_next/static/')) {
        srcs.add(src)
      }
    })
    expect(srcs.size).toBeGreaterThan(0)

    const contents: Array<{ src: string; text: string }> = []
    for (const src of srcs) {
      const res = await next.fetch(src)
      expect(res.status).toBe(200)
      contents.push({ src, text: await res.text() })
    }
    return contents
  }

  if (!isNextDev) {
    it('should not bundle Flight encodeReply or server-action-reducer in initial chunks for /', async () => {
      const scripts = await getInitialScriptContents('/')
      for (const { text } of scripts) {
        expect(text).not.toContain('The reply ended.')
        expect(text).not.toContain('was not found on the server.')
      }
    })

    it('should not bundle Flight encodeReply or server-action-reducer in initial chunks on a page importing a Server Action', async () => {
      const scripts = await getInitialScriptContents('/with-action')
      for (const { text } of scripts) {
        expect(text).not.toContain('The reply ended.')
        expect(text).not.toContain('was not found on the server.')
      }
    })
  }

  it('should lazily load server-action-reducer and encodeReply when invoking Server Actions, including bound references', async () => {
    const browser = await next.browser('/with-action')

    await browser.elementByCss('#run-action').click()
    await retry(async () => {
      expect(await browser.elementByCss('#result').text()).toBe('Hello, world!')
    })

    await browser.elementByCss('#run-bound-action').click()
    await retry(async () => {
      expect(await browser.elementByCss('#bound-result').text()).toBe(
        'bound:bound-ok'
      )
    })
  })
})
