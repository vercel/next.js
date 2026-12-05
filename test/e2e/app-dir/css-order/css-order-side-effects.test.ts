import { nextTestSetup } from 'e2e-utils'
import {
  options,
  SIDE_EFFECTS_PAGES,
  TURBO_MODES,
  WEBPACK_MODES_LOOSE,
  type CssChunkingValue,
  type SideEffectsPage,
} from './css-order.util'

// Webpack currently applies the client child's CSS module after the parent module in
// App Router server-component-with-client-child cases. Gate only those known divergences;
// the other package sideEffects scenarios share expectations across both bundlers.
// The fixture creates dummy packages locally; they are unavailable to deployment builds.
// @force-gate !deploy
describe.each(
  process.env.IS_TURBOPACK_TEST ? TURBO_MODES : WEBPACK_MODES_LOOSE
)('css-order sideEffects %s', (_label: string, value: CssChunkingValue) => {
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

  for (const page of SIDE_EFFECTS_PAGES.filter((page) => page.turbopackOnly)) {
    // @gate turbopack
    it(`should load correct styles for ${page.name}`, testPage(page))
  }
})
