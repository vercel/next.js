import { nextTestSetup } from 'e2e-utils'

describe('app dir - css - experimental inline css + cacheComponents', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
  })

  ;(isNextDev ? describe.skip : describe)('Production only', () => {
    it('should not crash with React error #137 when the same stylesheet arrives as <style> and <link>', async () => {
      const browser = await next.browser('/')

      // Collect page errors from the start, before any navigation.
      await browser.eval(`(window as any).__pageErrors = []
        window.addEventListener('error', (e) =>
          (window as any).__pageErrors.push(
            String((e as ErrorEvent).message || (e as any).error)
          )
        )`)

      await browser.elementByCss('a[href="/items"]').click()
      await browser.waitForElementByCss('a[href="/items/1"]')

      // The <Link prefetch> starts streaming its RSC response as soon as it
      // is in view; the page takes 1500ms to render, so click while it is
      // still streaming, like the reproduction in #102946.
      await new Promise((resolve) => setTimeout(resolve, 300))
      await browser.elementByCss('a[href="/items/1"]').click()

      // The destination must commit. On the buggy code it never does: the
      // navigation throws React error #137 and is stranded.
      await browser.waitForElementByCss('[data-testid="item-detail"]')

      const errors: string[] = await browser.eval(
        `(window as any).__pageErrors`
      )
      expect(
        errors.some((msg) => msg.includes('Minified React error #137'))
      ).toBe(false)
    })
  })
})
