import { nextTestSetup } from 'e2e-utils'
import {
  expectedRequests,
  isStrictMode,
  options,
  PAGES,
  TURBO_MODES,
  WEBPACK_MODES_LOOSE,
  type CssChunkingValue,
} from './css-order.util'

// TODO(deploy-test-completion): No deploy-specific incompatibility is
// documented.
// @force-gate !deploy
describe.each(
  process.env.IS_TURBOPACK_TEST ? TURBO_MODES : WEBPACK_MODES_LOOSE
)('css-order %s', (_label: string, value: CssChunkingValue) => {
  const { next, isNextDev } = nextTestSetup(options(value))
  for (const [page, pageInfo] of Object.entries(PAGES)) {
    const name = `should load correct styles on ${page}`
    if (
      // `strict` preserves ordering for conflict scenarios; loose/turbo/graph do not.
      // `conflictTurbo` applies to any Turbopack mode.
      (!isStrictMode(value) && pageInfo.conflict) ||
      (process.env.IS_TURBOPACK_TEST && pageInfo.conflictTurbo)
    ) {
      // Conflict scenarios won't support that case
      continue
    }
    it(name, async () => {
      const browser = await next.browser(pageInfo.url)
      expect(
        await browser
          .waitForElementByCss(pageInfo.selector)
          .getComputedCss('color')
      ).toBe(pageInfo.color)
      if (!isNextDev) {
        const stylesheets = await browser.elementsByCss(
          "link[rel='stylesheet']"
        )
        const files = await Promise.all(
          Array.from(stylesheets).map((e) => e.getAttribute('href'))
        )
        expect(files).toHaveLength(expectedRequests(value, pageInfo))
      }
      await browser.close()
    })
  }
})
