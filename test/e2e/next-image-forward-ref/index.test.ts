import { FileRef, nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import path from 'path'

// TODO(deploy-test-completion): Remove this suite from the deploy manifest.
// It was excluded as a known deploy failure without a documented root cause.
describe('next-image-forward-ref', () => {
  const appDir = path.join(__dirname, 'app')

  const { next } = nextTestSetup({
    files: new FileRef(appDir),
    dependencies: {
      'framer-motion': '7.6.9',
    },
  })

  it('allows framer-motion to animate opacity', async () => {
    const browser = await next.browser('/framer-motion')
    expect(
      Number(await browser.elementById('img').getComputedCss('opacity'))
    ).toBeCloseTo(1)
    await browser.elementById('img').click()
    await retry(async () => {
      expect(
        Number(await browser.elementById('img').getComputedCss('opacity'))
      ).toBeCloseTo(0)
    })
  })
})
