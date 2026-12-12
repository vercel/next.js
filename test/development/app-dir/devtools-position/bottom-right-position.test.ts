import { nextTestSetup } from 'e2e-utils'
import { expectLogoToStayAnchored, getDevIndicatorPosition } from './utils'

describe('devtools-position-bottom-right', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    nextConfig: {
      devIndicators: {
        position: 'bottom-right',
      },
    },
  })

  it('should devtools indicator position initially be bottom-right when configured', async () => {
    const browser = await next.browser('/')
    const style = await getDevIndicatorPosition(browser)
    expect(style).toContain('bottom: 20px')
    expect(style).toContain('right: 20px')
  })

  it('keeps the logo anchored when collapsing and reopening on the right', async () => {
    await expectLogoToStayAnchored(await next.browser('/'))
  })
})
