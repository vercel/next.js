import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('use-router-with-rewrites', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('should preserve current pathname when using useRouter.push with rewrites', async () => {
    const browser = await next.browser('/')
    await browser.elementById('router-push').click()

    const url = new URL(await browser.url())
    expect(url.pathname + url.search).toBe('/?param=1')
  })

  it('should preserve current pathname when using useRouter.replace with rewrites', async () => {
    const browser = await next.browser('/')
    await browser.elementById('router-replace').click()

    const url = new URL(await browser.url())
    expect(url.pathname + url.search).toBe('/?param=1')
  })

  it('should preserve current pathname when using Link with rewrites', async () => {
    const browser = await next.browser('/')
    await browser.elementByCss('a').click()

    const url = new URL(await browser.url())
    expect(url.pathname + url.search).toBe('/?param=1')
  })

  it('renders public hash links on the server', async () => {
    const $ = await next.render$('/?param=1')
    expect($('#hash-link').attr('href')).toBe('#about')
    expect($('#object-hash-link').attr('href')).toBe('#about')
    expect($('#masked-hash-link').attr('href')).toBe('/public#about')
  })

  it.each(['hash-link', 'object-hash-link'])(
    'preserves the public URL when clicking %s after hydration',
    async (id) => {
      const browser = await next.browser('/?param=1')
      const link = await browser.elementById(id)
      expect(await link.getAttribute('href')).toBe('#about')
      await link.click()

      await retry(async () => {
        const { pathname, search, hash } = new URL(await browser.url())
        expect(pathname + search + hash).toBe('/?param=1#about')
      })
    }
  )

  describe('rewrite to another segment', () => {
    it('should preserve current pathname when using useRouter.push with rewrites on dynamic route', async () => {
      const browser = await next.browser('/rewrite-to-another-segment/0')
      await browser.elementById('router-push').click()

      const url = new URL(await browser.url())
      expect(url.pathname + url.search).toBe(
        '/rewrite-to-another-segment/0?id=1'
      )
    })

    it('should preserve current pathname when using useRouter.replace with rewrites on dynamic route', async () => {
      const browser = await next.browser('/rewrite-to-another-segment/0')
      await browser.elementById('router-replace').click()

      const url = new URL(await browser.url())
      expect(url.pathname + url.search).toBe(
        '/rewrite-to-another-segment/0?id=2'
      )
    })

    it('should preserve current pathname when using Link with rewrites on dynamic route', async () => {
      const browser = await next.browser('/rewrite-to-another-segment/0')
      await browser.elementByCss('a').click()

      const url = new URL(await browser.url())
      expect(url.pathname + url.search).toBe(
        '/rewrite-to-another-segment/0?id=3'
      )
    })
  })

  // This is an edge case where rewrite won't work as expected due to trade-off,
  // but interpolates the query instead.
  describe('rewrite to same segment', () => {
    it('should preserve current pathname when using useRouter.push with rewrites on dynamic route', async () => {
      const browser = await next.browser('/rewrite-to-same-segment/0')
      await browser.elementById('router-push').click()

      await retry(async () => {
        expect(await browser.elementByCss('p').text()).toBe('1')
      })
      const url = new URL(await browser.url())
      expect(url.pathname + url.search).toBe('/rewrite-to-same-segment/1')
    })

    it('should preserve current pathname when using useRouter.replace with rewrites on dynamic route', async () => {
      const browser = await next.browser('/rewrite-to-same-segment/0')
      await browser.elementById('router-replace').click()

      await retry(async () => {
        expect(await browser.elementByCss('p').text()).toBe('2')
      })
      const url = new URL(await browser.url())
      expect(url.pathname + url.search).toBe('/rewrite-to-same-segment/2')
    })

    it('should preserve current pathname when using Link with rewrites on dynamic route', async () => {
      const browser = await next.browser('/rewrite-to-same-segment/0')
      await browser.elementByCss('a').click()

      await retry(async () => {
        expect(await browser.elementByCss('p').text()).toBe('3')
      })
      const url = new URL(await browser.url())
      expect(url.pathname + url.search).toBe('/rewrite-to-same-segment/3')
    })
  })
})
