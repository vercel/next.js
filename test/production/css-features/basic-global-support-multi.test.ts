import { nextTestSetup, type NextInstance } from 'e2e-utils'
import { join } from 'path'
import { getStylesheetContents } from './basic-global-support.util'

describe('Multi Global Support', () => {
  describe('without lightningcss', () => {
    const { next, isTurbopack } = nextTestSetup({
      files: join(__dirname, 'fixtures', 'multi-global'),
      nextConfig: {
        productionBrowserSourceMaps: true,
      },
    })

    it(`should've emitted a single CSS file`, async () => {
      await assertMultiGlobalCss(next, false, isTurbopack)
    })
  })

  describe('with lightningcss', () => {
    const { next, isTurbopack } = nextTestSetup({
      files: join(__dirname, 'fixtures', 'multi-global'),
      nextConfig: {
        productionBrowserSourceMaps: true,
        experimental: {
          useLightningcss: true,
        },
      },
    })

    it(`should've emitted a single CSS file`, async () => {
      await assertMultiGlobalCss(next, true, isTurbopack)
    })
  })
})

describe('Multi Global Support (reversed)', () => {
  describe('without lightningcss', () => {
    const { next, isTurbopack } = nextTestSetup({
      files: join(__dirname, 'fixtures', 'multi-global-reversed'),
      nextConfig: {
        productionBrowserSourceMaps: true,
      },
    })

    it(`should've emitted a single CSS file`, async () => {
      await assertMultiGlobalReversedCss(next, false, isTurbopack)
    })
  })

  describe('with lightningcss', () => {
    const { next, isTurbopack } = nextTestSetup({
      files: join(__dirname, 'fixtures', 'multi-global-reversed'),
      nextConfig: {
        productionBrowserSourceMaps: true,
        experimental: {
          useLightningcss: true,
        },
      },
    })

    it(`should've emitted a single CSS file`, async () => {
      await assertMultiGlobalReversedCss(next, true, isTurbopack)
    })
  })
})

async function assertMultiGlobalCss(
  next: NextInstance,
  useLightningcss: boolean,
  isTurbopack: boolean
) {
  const $ = await next.render$('/')

  const cssSheet = $('link[rel="stylesheet"]')
  const cssContent = await getStylesheetContents(next, cssSheet)

  if (isTurbopack && useLightningcss) {
    expect(cssContent).toMatchInlineSnapshot(`
     [
       "/_next/static/immutable/chunks/HASH.css:
     .red-text{color:red}
     .blue-text{color:#00f}",
     ]
    `)
  } else if (isTurbopack && !useLightningcss) {
    expect(cssContent).toMatchInlineSnapshot(`
     [
       "/_next/static/immutable/chunks/HASH.css:
     .red-text{color:red}
     .blue-text{color:#00f}",
     ]
    `)
  } else if (useLightningcss) {
    expect(cssContent).toMatchInlineSnapshot(`
     [
       "/_next/static/css/HASH.css:
     .red-text{color:red}.blue-text{color:#00f}",
     ]
    `)
  } else {
    expect(cssContent).toMatchInlineSnapshot(`
     [
       "/_next/static/css/HASH.css:
     .red-text{color:red}.blue-text{color:blue}",
     ]
    `)
  }
}

async function assertMultiGlobalReversedCss(
  next: NextInstance,
  useLightningcss: boolean,
  isTurbopack: boolean
) {
  const $ = await next.render$('/')

  const cssSheet = $('link[rel="stylesheet"]')
  const cssContent = await getStylesheetContents(next, cssSheet)

  if (isTurbopack && useLightningcss) {
    expect(cssContent).toMatchInlineSnapshot(`
     [
       "/_next/static/immutable/chunks/HASH.css:
     .blue-text{color:#00f}
     .red-text{color:red}",
     ]
    `)
  } else if (isTurbopack && !useLightningcss) {
    expect(cssContent).toMatchInlineSnapshot(`
     [
       "/_next/static/immutable/chunks/HASH.css:
     .blue-text{color:#00f}
     .red-text{color:red}",
     ]
    `)
  } else if (useLightningcss) {
    expect(cssContent).toMatchInlineSnapshot(`
     [
       "/_next/static/css/HASH.css:
     .blue-text{color:#00f}.red-text{color:red}",
     ]
    `)
  } else {
    expect(cssContent).toMatchInlineSnapshot(`
     [
       "/_next/static/css/HASH.css:
     .blue-text{color:blue}.red-text{color:red}",
     ]
    `)
  }
}
