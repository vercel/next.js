import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('pages-inline-bootstrap-order', () => {
  const { next, isNextDev, isTurbopack } = nextTestSetup({
    files: __dirname,
  })

  // Only Turbopack production builds inline a chunk-group bootstrap script.
  const expectsBootstrap = isTurbopack && !isNextDev

  it('renders inline scripts before the stylesheet links', async () => {
    const $ = await next.render$('/')
    const children = $('head').children().toArray()

    const bootstrapIndex = children.findIndex(
      (el) =>
        el.tagName === 'script' &&
        !$(el).attr('src') &&
        !$(el).attr('data-nscript') &&
        /globalThis\["TURBOPACK"\]/.test($(el).html() ?? '')
    )
    const beforeInteractiveIndex = children.findIndex(
      (el) => $(el).attr('id') === 'inline-before-interactive'
    )
    const firstStylesheetIndex = children.findIndex(
      (el) => el.tagName === 'link' && $(el).attr('rel') === 'stylesheet'
    )
    const firstScriptSrcIndex = children.findIndex(
      (el) => el.tagName === 'script' && !!$(el).attr('src')
    )

    expect(firstStylesheetIndex).toBeGreaterThan(-1)
    expect(beforeInteractiveIndex).toBeGreaterThan(-1)
    expect(beforeInteractiveIndex).toBeLessThan(firstStylesheetIndex)

    if (expectsBootstrap) {
      expect(bootstrapIndex).toBeGreaterThan(-1)
      const bootstrap = $(children[bootstrapIndex])
      expect(bootstrap.attr('nonce')).toBe('test-nonce')
      expect(bootstrap.attr('crossorigin')).toBe('anonymous')

      // An inline script after a pending stylesheet blocks the HTML parser
      // until the CSS has loaded, delaying discovery of the deferred chunks.
      expect(bootstrapIndex).toBeGreaterThan(beforeInteractiveIndex)
      expect(bootstrapIndex).toBeLessThan(firstStylesheetIndex)
      // The bootstrap queue must exist before the runtime chunk runs.
      expect(firstScriptSrcIndex).toBeGreaterThan(-1)
      expect(bootstrapIndex).toBeLessThan(firstScriptSrcIndex)
    } else {
      expect(bootstrapIndex).toBe(-1)
    }
  })

  it('hydrates and applies styles', async () => {
    const browser = await next.browser('/')
    expect(await browser.eval('window.beforeInteractiveRan')).toBe(true)
    expect(
      await browser.eval(`getComputedStyle(document.querySelector('p')).color`)
    ).toBe('rgb(0, 0, 255)')
    expect(await browser.eval(`getComputedStyle(document.body).color`)).toBe(
      'rgb(255, 0, 0)'
    )

    await browser.elementByCss('#increment').click()
    await retry(async () => {
      expect(await browser.elementByCss('#increment').text()).toBe('count: 1')
    })
  })
})
