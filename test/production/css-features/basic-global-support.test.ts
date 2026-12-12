import { nextTestSetup } from 'e2e-utils'
import { join } from 'path'
import { assertSingleGlobalCss } from './basic-global-support.util'

describe('Basic Global Support', () => {
  describe('without lightningcss', () => {
    const { next, isTurbopack } = nextTestSetup({
      files: join(__dirname, 'fixtures', 'single-global'),
      nextConfig: {
        productionBrowserSourceMaps: true,
      },
    })

    it(`should've emitted a single CSS file`, async () => {
      await assertSingleGlobalCss(next, false, isTurbopack)
    })
  })

  describe('with lightningcss', () => {
    const { next, isTurbopack } = nextTestSetup({
      files: join(__dirname, 'fixtures', 'single-global'),
      nextConfig: {
        productionBrowserSourceMaps: true,
        experimental: {
          useLightningcss: true,
        },
      },
    })

    it(`should've emitted a single CSS file`, async () => {
      await assertSingleGlobalCss(next, true, isTurbopack)
    })
  })
})
