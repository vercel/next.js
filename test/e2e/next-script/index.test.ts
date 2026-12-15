import { nextTestSetup } from 'e2e-utils'

// TODO(deploy-test-completion): Remove this suite from the deploy manifest.
// It was excluded as a known deploy failure without a documented root cause.
for (const [name, strategy] of [
  ['beforeInteractive', 'beforeInteractive'],
  ['empty strategy', 'afterInteractive'],
]) {
  describe(`${name} in document`, () => {
    const page = `export default function Home() { return <p>Home page</p> }`
    const beforeInteractive = strategy === 'beforeInteractive'
    const strategyProp = beforeInteractive ? 'strategy="beforeInteractive"' : ''
    const lodash =
      'https://cdnjs.cloudflare.com/ajax/libs/lodash.js/4.17.20/lodash.min.js'
    const bodySrc = beforeInteractive
      ? 'https://www.google-analytics.com/analytics.js'
      : lodash

    // Use different pages for each placement so the scripts can't mask one
    // another, while sharing one build per strategy.
    const { next } = nextTestSetup({
      files: {
        'pages/head.js': page,
        'pages/body.js': page,
        'pages/_document.js': `
          import { Html, Head, Main, NextScript } from 'next/document'
          import Script from 'next/script'

          export default function Document({ __NEXT_DATA__: { page } }) {
            return (
              <Html>
                <Head>
                  {page === '/head' && <Script src="${lodash}" ${strategyProp} />}
                </Head>
                <body>
                  <Main />
                  <NextScript />
                  {page === '/body' && <Script src="${bodySrc}" ${strategyProp} />}
                </body>
              </Html>
            )
          }
        `,
      },
    })

    for (const placement of ['Head', 'body']) {
      describe(placement, () => {
        it('Script is injected server-side', async () => {
          const browser = await next.browser(`/${placement.toLowerCase()}`)
          try {
            const script = await browser.eval(
              `document.querySelector('script[data-nscript="${strategy}"]')`
            )
            expect(script).not.toBeNull()
          } finally {
            await browser.close()
          }
        })
      })
    }
  })
}
