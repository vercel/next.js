import type { Playwright } from 'e2e-utils'
import { retry, waitForDevToolsIndicator } from 'next-test-utils'

export async function getDevIndicatorPosition(browser: Playwright) {
  // assert before eval() to prevent race condition
  await waitForDevToolsIndicator(browser)

  const style = await browser.eval(() => {
    return (
      [].slice
        .call(document.querySelectorAll('nextjs-portal'))
        .find((p) => p.shadowRoot.querySelector('[data-nextjs-toast]'))
        // portal
        ?.shadowRoot?.querySelector('[data-nextjs-toast]')
        ?.getAttribute('style') || ''
    )
  })
  return style || ''
}

export async function expectLogoToStayAnchored(browser: Playwright) {
  await waitForDevToolsIndicator(browser)
  await browser.eval(() => console.error('Expand the DevTools badge'))

  const badge = browser.locator('[data-next-badge]')
  const collapse = badge.locator('[data-issues-collapse]')
  const logo = badge.locator('[data-next-mark]')
  await collapse.waitFor()
  // Wait for the initial expansion to settle before recording the logo position.
  await badge.scrollIntoViewIfNeeded()
  const initialX = await logo.evaluate((el) => el.getBoundingClientRect().x)

  // Keep the real width transition available to seek, even on a slow runner.
  await badge.evaluate((el) => {
    el.style.transitionDuration = '60s'
  })
  for (const button of [collapse, logo]) {
    await button.click()
    const [start, middle, end] = await retry(() =>
      badge.evaluate((el) => {
        const transition = el
          .getAnimations()
          .find(
            (a) =>
              a instanceof CSSTransition && a.transitionProperty === 'width'
          )
        if (!transition)
          throw new Error('Waiting for the badge width transition')

        const mark = el.querySelector('[data-next-mark]')!
        const duration = Number(transition.effect!.getComputedTiming().duration)
        transition.pause()
        const samples = [0, 0.5, 1].map((fraction) => {
          transition.currentTime = duration * fraction
          return {
            width: el.getBoundingClientRect().width,
            x: mark.getBoundingClientRect().x,
          }
        })
        transition.finish()
        return samples
      })
    )

    expect(middle.width).toBeGreaterThan(Math.min(start.width, end.width))
    expect(middle.width).toBeLessThan(Math.max(start.width, end.width))
    for (const { x } of [start, middle, end]) {
      expect(Math.abs(x - initialX)).toBeLessThanOrEqual(1)
    }
  }
}
