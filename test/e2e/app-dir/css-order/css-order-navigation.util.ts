import { nextTestSetup } from 'e2e-utils'
import {
  allPairs,
  options,
  PAGES,
  shouldSkipConflict,
  TURBO_MODES,
  WEBPACK_MODES_LOOSE,
  type CssChunkingValue,
} from './css-order.util'

export const CSS_ORDER_MODES = process.env.IS_TURBOPACK_TEST
  ? TURBO_MODES
  : WEBPACK_MODES_LOOSE

export function runCssOrderTests(
  value: CssChunkingValue,
  group: 'basic' | 'other' = 'other'
) {
  const { next, isNextDev, isTurbopack, isRspack } = nextTestSetup(
    options(value)
  )
  // Pairs never cross groups. Keep the largest group in its own dev worker.
  const split = isNextDev && !isTurbopack && !isRspack
  for (const ordering of allPairs) {
    if (
      split &&
      (PAGES[ordering[0]].group === 'basic') !== (group === 'basic')
    ) {
      continue
    }
    const name = `should load correct styles navigating ${ordering.join(
      ' -> '
    )}`
    if (shouldSkipConflict(ordering)) {
      // Conflict scenarios won't support that case
      continue
    }
    // TODO fix this case
    let broken = ordering.some(
      (page) =>
        PAGES[page].brokenLoading || (isNextDev && PAGES[page].brokenLoadingDev)
    )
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
      }
      const navigate = async (page) => {
        await browser.waitForElementByCss('#' + page).click()
      }
      await check(start)
      for (const page of ordering.slice(1)) {
        await navigate(page)
        await check(PAGES[page])
      }
      await browser.close()
    })
  }
}
