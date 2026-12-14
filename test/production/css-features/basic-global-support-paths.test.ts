import { nextTestSetup } from 'e2e-utils'
import { join } from 'path'
import { assertSingleGlobalCss } from './basic-global-support.util'

describe('Basic Global Support with special characters in path', () => {
  describe('without lightningcss', () => {
    const { next, isTurbopack } = nextTestSetup({
      files: join(
        __dirname,
        'fixtures',
        'single-global-special-characters',
        'a+b'
      ),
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
      files: join(
        __dirname,
        'fixtures',
        'single-global-special-characters',
        'a+b'
      ),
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

describe('Basic Global Support with src/ dir', () => {
  describe('without lightningcss', () => {
    const { next, isTurbopack } = nextTestSetup({
      files: join(__dirname, 'fixtures', 'single-global-src'),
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
      files: join(__dirname, 'fixtures', 'single-global-src'),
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
