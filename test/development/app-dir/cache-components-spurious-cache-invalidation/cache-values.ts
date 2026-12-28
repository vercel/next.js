import type { NextInstance, Playwright } from 'e2e-utils'
import { retry } from 'next-test-utils'

export async function readCachedValue(browser: Playwright) {
  return browser.elementById('cached-value').text()
}

// Right after the dev server starts, it may still be settling (e.g.
// finishing startup compiles), so wait until the cached value is stable
// across reloads before asserting anything about invalidation.
export async function waitForStableCachedValue(
  next: NextInstance,
  browser: Playwright
) {
  let stableValue: string = ''
  await retry(async () => {
    await browser.loadPage(next.url + '/')
    const first = await readCachedValue(browser)
    await browser.loadPage(next.url + '/')
    const second = await readCachedValue(browser)
    expect(second).toBe(first)
    stableValue = second
  }, 15_000)
  return stableValue
}
