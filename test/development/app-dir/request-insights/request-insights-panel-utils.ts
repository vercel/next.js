import type { NextInstance } from 'e2e-utils'
import { retry, toggleDevToolsIndicatorPopover } from 'next-test-utils'

export async function openRequestInsightsPanel(
  browser: Awaited<ReturnType<NextInstance['browser']>>
) {
  await toggleDevToolsIndicatorPopover(browser)
  await browser.elementByCss('[data-request-insights]').click()
  await browser.waitForElementByCss('.request-insights-list-toolbar')
  // The panel selector's exit animation keeps its click-outside handler alive.
  // Wait for it to unmount so the next click does not close the new panel.
  await retry(async () => {
    const selectorMenuGone = await browser.eval(() => {
      const root = document.querySelector('nextjs-portal')?.shadowRoot
      return !root?.querySelector('#nextjs-dev-tools-menu')
    })
    expect(selectorMenuGone).toBe(true)
  })
}
