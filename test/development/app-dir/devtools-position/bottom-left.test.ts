import { nextTestSetup } from 'e2e-utils'
import { retry, waitForDevToolsIndicator } from 'next-test-utils'
import { expectLogoToStayAnchored, getDevIndicatorPosition } from './utils'

describe('devtools-position-bottom-left', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    nextConfig: {
      devIndicators: {
        position: 'bottom-left',
      },
    },
  })

  it('should devtools indicator position initially be bottom-left when configured', async () => {
    const browser = await next.browser('/')
    const style = await getDevIndicatorPosition(browser)
    expect(style).toContain('bottom: 20px')
    expect(style).toContain('left: 20px')
  })

  it('keeps the logo anchored when collapsing and reopening on the left', async () => {
    await expectLogoToStayAnchored(await next.browser('/'))
  })

  it('drags the Issues button without opening it or clicking the app underneath', async () => {
    const browser = await next.browser('/')
    await waitForDevToolsIndicator(browser)
    await browser.eval(() => console.error('Show an issue on the badge'))

    const issue = browser.getByRole('button', { name: 'Open 1 issue' })
    const checkbox = browser.getByRole('checkbox', { name: 'App control' })
    await issue.dragTo(checkbox)
    await retry(async () => {
      const position = await getDevIndicatorPosition(browser)
      expect(position).toContain('top: 20px')
      expect(position).toContain('right: 20px')
    })
    expect(await browser.locateRedbox().isVisible()).toBe(false)
    expect(await checkbox.isChecked()).toBe(false)

    await checkbox.click()
    expect(await checkbox.isChecked()).toBe(true)
    await issue.click()
    await browser.locateRedbox().waitFor()
  })
})
