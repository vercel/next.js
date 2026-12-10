import { nextTestSetup, type NextInstance } from 'e2e-utils'
import { retry } from 'next-test-utils'
import {
  expectProxyGoError,
  i18nError,
  pagesRouterError,
  startOrBuild,
} from '../native-proxy-go.util'

// @force-gate turbopack && !deploy
describe('native-proxy-go requires an App Router application', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  const proxyWorks = async (next: NextInstance) =>
    (await next.fetch('/native-proxy/inspect')).headers.get('x-go-proxy') ===
    'yes'

  it.each([
    [
      'a Pages Router page',
      'pages/legacy.tsx',
      'export default function Page() { return null }',
    ],
    [
      'only a Pages Router API route',
      'pages/api/legacy.ts',
      'export default function handler(_req: any, res: any) { res.end() }',
    ],
  ])('rejects %s', async (_, file, content) => {
    await next.patchFile(file, content)
    try {
      await expectProxyGoError(next, isNextDev, pagesRouterError)
    } finally {
      await next.deleteFile(file)
    }
  })

  it('rejects an i18n configuration', async () => {
    const config = await next.readFile('next.config.ts')
    await next.patchFile(
      'next.config.ts',
      config.replace(
        'experimental: {',
        `i18n: { locales: ['en', 'fr'], defaultLocale: 'en' }, experimental: {`
      )
    )
    try {
      await expectProxyGoError(next, isNextDev, i18nError)
    } finally {
      await next.patchFile('next.config.ts', config)
    }
  })

  it('allows a pages directory without routes', async () => {
    // Custom _app, _document and _error files are not routes. A production
    // build of an App Router application cannot include them without pages
    // regardless of proxy.go, so only development checks them.
    const files: Record<string, string> = isNextDev
      ? {
          'pages/_app.tsx': `export default function App({ Component, pageProps }: any) {
            return <Component {...pageProps} />
          }`,
          'pages/_document.tsx': `import { Html, Head, Main, NextScript } from 'next/document'
          export default function Document() {
            return (
              <Html>
                <Head />
                <body>
                  <Main />
                  <NextScript />
                </body>
              </Html>
            )
          }`,
          'pages/_error.tsx': `export default function Error() { return null }`,
        }
      : { 'pages/README.md': 'Not a route.' }
    for (const [file, content] of Object.entries(files)) {
      await next.patchFile(file, content)
    }
    try {
      const { ok, output } = await startOrBuild(next, isNextDev, proxyWorks)
      expect(output).not.toContain(pagesRouterError)
      expect(ok).toBe(true)
    } finally {
      for (const file of Object.keys(files)) {
        await next.deleteFile(file)
      }
    }
  })

  // Production builds are checked once; the dev server watches for changes.
  // @force-gate dev
  it('reports and clears errors while the dev server runs', async () => {
    const config = await next.readFile('next.config.ts')
    await next.start()
    try {
      expect(await proxyWorks(next)).toBe(true)

      await next.patchFile(
        'pages/legacy.tsx',
        'export default function Page() { return null }'
      )
      await retry(async () => {
        await next.fetch('/')
        expect(next.cliOutput).toContain(pagesRouterError)
      })
      await next.deleteFile('pages/legacy.tsx')
      await retry(async () => {
        expect(await proxyWorks(next)).toBe(true)
      })

      const outputStart = next.cliOutput.length
      await next.patchFile(
        'next.config.ts',
        config.replace(
          'experimental: {',
          `i18n: { locales: ['en', 'fr'], defaultLocale: 'en' }, experimental: {`
        )
      )
      await retry(async () => {
        await next.fetch('/')
        expect(next.cliOutput.slice(outputStart)).toContain(i18nError)
      })
      await next.patchFile('next.config.ts', config)
      await retry(async () => {
        expect(await proxyWorks(next)).toBe(true)
      })
    } finally {
      await next.stop()
      await next.deleteFile('pages/legacy.tsx')
      await next.patchFile('next.config.ts', config)
    }
  })
})
