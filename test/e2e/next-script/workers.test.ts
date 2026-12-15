import { nextTestSetup, type Playwright } from 'e2e-utils'
import { retry } from 'next-test-utils'

// TODO(deploy-test-completion): Remove this suite from the deploy manifest.
// It was excluded as a known deploy failure without a documented root cause.
const describeWorkers = process.env.IS_TURBOPACK_TEST ? describe.skip : describe

const externalScriptPage = `
  import Script from 'next/script'

  export default function Page() {
    return (
      <Script
        src="https://cdn.jsdelivr.net/npm/cookieconsent@3/build/cookieconsent.min.js"
        strategy="worker"
      />
    )
  }
`

describeWorkers('experimental.nextScriptWorkers', () => {
  describe('experimental.nextScriptWorkers: false with no Partytown dependency', () => {
    const { next } = nextTestSetup({
      files: {
        'pages/index.js': externalScriptPage,
      },
    })

    it('Partytown snippet is not injected to head if not enabled in configuration', async () => {
      let browser: Playwright

      try {
        browser = await next.browser('/')

        const snippetScript = await browser.eval(
          `document.querySelector('script[data-partytown]')`
        )

        expect(snippetScript).toEqual(null)
      } finally {
        if (browser) await browser.close()
      }
    })
  })
})

describeWorkers('experimental.nextScriptWorkers', () => {
  function buildInlineScriptPage(script: string) {
    return `
        import Script from 'next/script'

        export default function Page() {
          return (
            <>
              ${script}
              <div id="text" />
            </>
          )
        }
      `
  }
  const { next } = nextTestSetup({
    nextConfig: {
      experimental: {
        nextScriptWorkers: true,
      },
    },
    files: {
      'pages/index.js': externalScriptPage,
      'pages/children.js': buildInlineScriptPage(
        `<Script id="inline-script" strategy="worker">{"document.getElementById('text').textContent += 'abc'"}</Script>`
      ),
      'pages/inner-html.js': buildInlineScriptPage(
        `<Script id="inline-script" strategy="worker" dangerouslySetInnerHTML={{__html: "document.getElementById('text').textContent += 'abcd'"}}/>`
      ),
    },
    dependencies: {
      '@builder.io/partytown': '0.4.2',
    },
  })
  describe('experimental.nextScriptWorkers: true with required Partytown dependency for external script', () => {
    it('Partytown snippets are injected to head if enabled in configuration', async () => {
      let browser: Playwright

      try {
        browser = await next.browser('/')

        const snippetScript = await browser.eval(
          `document.querySelector('script[data-partytown]').innerHTML`
        )
        const configScript = await browser.eval(
          `document.querySelector('script[data-partytown-config]').innerHTML`
        )

        expect(snippetScript).not.toEqual(null)

        // A default config is included that points to the correct folder that hosts partytown's static files
        expect(configScript).not.toEqual(null)
        expect(configScript.replace(/(?: *[\n\r])+ */g, '')).toEqual(
          'partytown = {lib: "/_next/static/~partytown/"};'
        )
      } finally {
        if (browser) await browser.close()
      }
    })

    it('Worker scripts are modified by Partytown to execute on a worker thread', async () => {
      let browser: Playwright

      try {
        browser = await next.browser('/')

        // Partytown modifies type to "text/partytown-x" after it has been executed in the web worker
        await retry(async () => {
          const processedWorkerScripts = await browser.eval(
            `document.querySelectorAll('script[type="text/partytown-x"]').length`
          )
          expect(processedWorkerScripts).toBeGreaterThan(0)
        }, 30000)
      } finally {
        if (browser) await browser.close()
      }
    })
  })

  describe('experimental.nextScriptWorkers: true with required Partytown dependency for inline script (children)', () => {
    it('Inline worker script through children is modified by Partytown to execute on a worker thread', async () => {
      let browser: Playwright

      try {
        browser = await next.browser('/children')

        // Partytown modifies type to "text/partytown-x" after it has been executed in the web worker
        await retry(async () => {
          const processedWorkerScripts = await browser.eval(
            `document.querySelectorAll('script[type="text/partytown-x"]').length`
          )
          expect(processedWorkerScripts).toBe(1)
        }, 30000)

        const text = await browser.elementById('text').text()
        expect(text).toBe('abc')
      } finally {
        if (browser) await browser.close()
      }
    })
  })

  describe('experimental.nextScriptWorkers: true with required Partytown dependency for inline script (dangerouslySetInnerHTML)', () => {
    it('Inline worker script through dangerouslySetInnerHtml is modified by Partytown to execute on a worker thread', async () => {
      let browser: Playwright

      try {
        browser = await next.browser('/inner-html')

        // Partytown modifies type to "text/partytown-x" after it has been executed in the web worker
        await retry(async () => {
          const processedWorkerScripts = await browser.eval(
            `document.querySelectorAll('script[type="text/partytown-x"]').length`
          )
          expect(processedWorkerScripts).toBe(1)
        }, 30000)

        const text = await browser.elementById('text').text()
        expect(text).toBe('abcd')
      } finally {
        if (browser) await browser.close()
      }
    })
  })
})

describeWorkers('experimental.nextScriptWorkers', () => {
  describe('experimental.nextScriptWorkers: true with config override', () => {
    const { next } = nextTestSetup({
      nextConfig: {
        experimental: {
          nextScriptWorkers: true,
        },
      },
      files: {
        'pages/_document.js': `
        import Document, { Html, Head, Main, NextScript } from "next/document";

        class MyDocument extends Document {
          render() {
            return (
              <Html>
                <Head>
                  <script
                    data-partytown-config
                    dangerouslySetInnerHTML={{
                      __html: \`
                      partytown = {
                        lib: "/_next/static/~partytown/",
                        debug: true
                      };
                    \`,
                    }}
                  />
                </Head>
                <body>
                  <Main />
                  <NextScript />
                </body>
              </Html>
            );
          }
        }

        export default MyDocument;
        `,
        'pages/index.js': externalScriptPage,
      },
      dependencies: {
        '@builder.io/partytown': '0.4.2',
      },
    })

    it('Partytown config script is overwritten', async () => {
      let browser: Playwright

      try {
        browser = await next.browser('/')

        const configScript = await browser.eval(
          `document.querySelector('script[data-partytown-config]').innerHTML`
        )

        expect(configScript).not.toEqual(null)
        expect(configScript.replace(/(?: *[\n\r])+ */g, '')).toEqual(
          'partytown = {lib: "/_next/static/~partytown/",debug: true};'
        )
      } finally {
        if (browser) await browser.close()
      }
    })
  })
})
