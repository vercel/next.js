import { nextTestSetup } from 'e2e-utils'
import {
  allPairs,
  options,
  PAGES,
  shouldSkipConflict,
  TURBO_MODES,
  WEBPACK_MODES_TRUE,
  type CssChunkingValue,
} from './css-order.util'

// TODO(deploy-test-completion): No deploy-specific incompatibility is
// documented.
// @force-gate !deploy
describe.each(process.env.IS_TURBOPACK_TEST ? TURBO_MODES : WEBPACK_MODES_TRUE)(
  'css-order %s',
  (_label: string, value: CssChunkingValue) => {
    const { next, isNextDev } = nextTestSetup(options(value))
    for (const ordering of allPairs) {
      const name = `should load correct styles navigating back again ${ordering.join(
        ' -> '
      )} -> ${ordering.join(' -> ')}`
      if (shouldSkipConflict(ordering)) {
        // Conflict scenarios won't support that case
        continue
      }
      // TODO fix this case
      let broken =
        isNextDev || ordering.some((page) => PAGES[page].brokenLoading)
      if (broken) {
        it.todo(name)
        continue
      }
      it(name, async () => {
        const start = PAGES[ordering[0]]
        const browser = await next.browser(start.url)
        const check = async (pageInfo) => {
          expect(
            await browser
              .waitForElementByCss(pageInfo.selector)
              .getComputedCss('color')
          ).toBe(pageInfo.color)
          if (pageInfo.background) {
            expect(
              await browser
                .waitForElementByCss(pageInfo.selector)
                .getComputedCss('background-color')
            ).toBe(pageInfo.background)
          }
        }
        const navigate = async (page) => {
          await browser.waitForElementByCss('#' + page).click()
        }
        await check(start)
        for (const page of ordering.slice(1)) {
          await navigate(page)
          await check(PAGES[page])
        }
        for (const page of ordering) {
          await navigate(page)
          await check(PAGES[page])
        }
        await browser.close()
      })
    }
  }
)
