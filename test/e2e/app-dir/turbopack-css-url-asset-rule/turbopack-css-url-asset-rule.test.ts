import { nextTestSetup } from 'e2e-utils'

// The fixture configures `turbopack.rules`, which webpack doesn't read.
// @force-gate turbopack
describe('turbopack-css-url-asset-rule', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  async function expectImage(url: string) {
    const { pathname, search } = new URL(url)
    expect(pathname).toMatch(/^\/_next\/static\/(.+\/)?media\/logo\.\w+\.webp$/)
    const res = await next.fetch(pathname + search)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/webp')
  }

  async function backgroundImageUrl(
    browser: Awaited<ReturnType<typeof next.browser>>,
    selector: string
  ) {
    const backgroundImage = await browser.eval(
      `getComputedStyle(document.querySelector(${JSON.stringify(selector)})).backgroundImage`
    )
    // The computed value is resolved against the stylesheet URL.
    const match = /^url\("(.+)"\)$/.exec(backgroundImage)
    expect(match).not.toBeNull()
    return match![1]
  }

  it('rewrites a CSS url() matched by a `type: asset` rule to the emitted asset', async () => {
    const browser = await next.browser('/')
    await expectImage(await backgroundImageUrl(browser, '#queried'))
  })

  it('rewrites a CSS url() not matched by the rule to the emitted asset', async () => {
    const browser = await next.browser('/')
    await expectImage(await backgroundImageUrl(browser, '#plain'))
  })

  it('resolves a JS import matched by the rule to the emitted asset URL', async () => {
    const browser = await next.browser('/')
    await expectImage(
      await browser.eval(`document.querySelector('#js-import').src`)
    )
  })

  it.each(['server', 'client'])(
    'resolves a CSS import matched by the rule in a %s component to the emitted asset URL',
    async (kind) => {
      const browser = await next.browser('/css-import')
      const url = await browser.elementByCss(`#${kind}`).getAttribute('href')
      expect(url).toMatch(/\/_next\/static\/(.+\/)?media\/raw\.[\w~.-]+\.css/)

      const res = await next.fetch(url)
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('.raw-marker')
    }
  )

  it('emits a CSS file referenced with `new URL()` in a server component as an asset', async () => {
    const $ = await next.render$('/css-import')
    // On the server this is a `file:` URL, so only the emitted file name is meaningful.
    expect($('#new-url').attr('data-url')).toMatch(/\/raw\.[\w~.-]+\.css$/)
  })
})
