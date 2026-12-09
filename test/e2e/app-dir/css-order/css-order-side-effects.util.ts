import { nextTestSetup } from 'e2e-utils'
import {
  options,
  SIDE_EFFECTS_PAGES,
  type CssChunkingValue,
  type SideEffectsPage,
} from './css-order.util'

export function runCssOrderSideEffectsTests(
  value: CssChunkingValue,
  registerTurbopackTest: (name: string, body: () => Promise<void>) => void
) {
  const { next } = nextTestSetup(options(value))
  const testPage = (page: SideEffectsPage) => async () => {
    const browser = await next.browser(page.url)
    const element = browser.waitForElementByCss(page.selector)

    expect(await element.getComputedCss('color')).toBe(page.color)
    expect(await element.getComputedCss('background-color')).toBe(
      page.background
    )
    await browser.close()
  }

  for (const page of SIDE_EFFECTS_PAGES.filter((page) => !page.turbopackOnly)) {
    it(`should load correct styles for ${page.name}`, testPage(page))
  }

  // Webpack currently applies the client child's CSS module after the parent module in
  // App Router server-component-with-client-child cases. Gate only those known divergences;
  // the other package sideEffects scenarios share expectations across both bundlers.
  for (const page of SIDE_EFFECTS_PAGES.filter((page) => page.turbopackOnly)) {
    registerTurbopackTest(
      `should load correct styles for ${page.name}`,
      testPage(page)
    )
  }
}
