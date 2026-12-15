import { nextTestSetup, type Playwright } from 'e2e-utils'

// TODO(deploy-test-completion): Remove this suite from the deploy manifest.
// It was excluded as a known deploy failure without a documented root cause.
describe('beforeInteractive in document Head', () => {
  const { next } = nextTestSetup({
    files: {
      'pages/_document.js': `
        import { Html, Head, Main, NextScript } from 'next/document'
        import Script from 'next/script'

        export default function Document() {
          return (
            <Html>
              <Head>
                <Script
                  src="https://cdnjs.cloudflare.com/ajax/libs/lodash.js/4.17.20/lodash.min.js"
                  strategy="beforeInteractive"
                ></Script>
              </Head>
              <body>
                <Main />
                <NextScript />
              </body>
            </Html>
          )
        }
      `,
      'pages/index.js': `
        export default function Home() {
          return (
            <>
              <p>Home page</p>
            </>
          )
        }
      `,
    },
  })

  it('Script is injected server-side', async () => {
    let browser: Playwright

    try {
      browser = await next.browser('/')

      const script = await browser.eval(
        `document.querySelector('script[data-nscript="beforeInteractive"]')`
      )
      expect(script).not.toBeNull()
    } finally {
      if (browser) await browser.close()
    }
  })
})

describe('beforeInteractive in document body', () => {
  const { next } = nextTestSetup({
    files: {
      'pages/_document.js': `
        import { Html, Head, Main, NextScript } from 'next/document'
        import Script from 'next/script'

        export default function Document() {
          return (
            <Html>
              <Head />
              <body>
                <Main />
                <NextScript />
                <Script
                  src="https://www.google-analytics.com/analytics.js"
                  strategy="beforeInteractive"
                />
              </body>
            </Html>
          )
        }
      `,
      'pages/index.js': `
        export default function Home() {
          return (
            <>
              <p>Home page</p>
            </>
          )
        }
      `,
    },
  })

  it('Script is injected server-side', async () => {
    let browser: Playwright

    try {
      browser = await next.browser('/')

      const script = await browser.eval(
        `document.querySelector('script[data-nscript="beforeInteractive"]')`
      )

      expect(script).not.toBeNull()
    } finally {
      if (browser) await browser.close()
    }
  })
})

describe('empty strategy in document Head', () => {
  const { next } = nextTestSetup({
    files: {
      'pages/_document.js': `
        import { Html, Head, Main, NextScript } from 'next/document'
        import Script from 'next/script'

        export default function Document() {
          return (
            <Html>
              <Head>
                <Script
                  src="https://cdnjs.cloudflare.com/ajax/libs/lodash.js/4.17.20/lodash.min.js"
                ></Script>
              </Head>
              <body>
                <Main />
                <NextScript />
              </body>
            </Html>
          )
        }
      `,
      'pages/index.js': `
        export default function Home() {
          return (
            <>
              <p>Home page</p>
            </>
          )
        }
      `,
    },
  })

  it('Script is injected server-side', async () => {
    let browser: Playwright

    try {
      browser = await next.browser('/')

      const script = await browser.eval(
        `document.querySelector('script[data-nscript="afterInteractive"]')`
      )
      expect(script).not.toBeNull()
    } finally {
      if (browser) await browser.close()
    }
  })
})

describe('empty strategy in document body', () => {
  const { next } = nextTestSetup({
    files: {
      'pages/_document.js': `
        import { Html, Head, Main, NextScript } from 'next/document'
        import Script from 'next/script'

        export default function Document() {
          return (
            <Html>
              <Head/>
              <body>
                <Main />
                <NextScript />
                <Script
                  src="https://cdnjs.cloudflare.com/ajax/libs/lodash.js/4.17.20/lodash.min.js"
                />
              </body>
            </Html>
          )
        }
      `,
      'pages/index.js': `
        export default function Home() {
          return (
            <>
              <p>Home page</p>
            </>
          )
        }
      `,
    },
  })

  it('Script is injected server-side', async () => {
    let browser: Playwright

    try {
      browser = await next.browser('/')

      const script = await browser.eval(
        `document.querySelector('script[data-nscript="afterInteractive"]')`
      )
      expect(script).not.toBeNull()
    } finally {
      if (browser) await browser.close()
    }
  })
})
