import { isNextDev, nextTestSetup } from 'e2e-utils'
import cheerio from 'cheerio'
import { assertNoConsoleErrors, gate } from 'next-test-utils'
const describeCacheComponents = isNextDev ? describe.skip : describe

function runCustomBotTests(parallelRouteMetadata: boolean) {
  const { next, isNextDeploy } = nextTestSetup({
    files: __dirname,
    overrideFiles: {
      'next.config.js': `
        module.exports = {
          cacheComponents: true,
          htmlLimitedBots: /MyBot/i,
          experimental: {
            parallelRouteMetadata: ${parallelRouteMetadata},
          },
        }
      `,
    },
  })

  it('should serve a fully dynamic render with blocking metadata to a configured HTML-limited bot', async () => {
    const res = await next.fetch('/partial', {
      headers: {
        'user-agent': 'MyBot',
      },
    })

    expect(res.status).toBe(200)
    // The deployment proxy consumes this internal header.
    if (!isNextDeploy) {
      expect(res.headers.get('x-nextjs-postponed')).toBeNull()
    }

    const $ = cheerio.load(await res.text())
    expect($('head title').text()).toBe('dynamic title')
    expect($('body title').length).toBe(0)
    expect($('#dynamic-content').text()).toBe('dynamic content')
    expect($('#dynamic-fallback').length).toBe(0)
  })

  it('should block metadata for a configured bot within a full user agent', async () => {
    const res = await next.fetch('/partial', {
      headers: {
        'user-agent':
          'Mozilla/5.0 (compatible; MyBot; +https://example.com/bot)',
      },
    })

    expect(res.status).toBe(200)

    const $ = cheerio.load(await res.text())
    expect($('head title').text()).toBe('dynamic title')
    expect($('body title').length).toBe(0)
  })

  it('should serve the PPR shell with streamed metadata to regular user agents', async () => {
    const res = await next.fetch('/partial')

    expect(res.status).toBe(200)
    // The deployment proxy consumes this internal header.
    if (!isNextDeploy) {
      expect(res.headers.get('x-nextjs-postponed')).toBe('1')
    }

    const $ = cheerio.load(await res.text())
    expect($('body title').text()).toBe('dynamic title')
    expect($('#dynamic-content').text()).toBe('dynamic content')
  })

  it('should hydrate blocking metadata without errors', async () => {
    const browser = await next.browser('/partial', {
      userAgent: 'MyBot',
      pushErrorAsConsoleLog: true,
    })

    expect(
      await browser
        .waitForElementByCss('head title', { state: 'attached' })
        .text()
    ).toBe('dynamic title')
    await assertNoConsoleErrors(browser)
  })

  it('should continue streaming the body after blocking metadata for a configured HTML-limited bot', async () => {
    const abortController = new AbortController()
    let body:
      | (AsyncIterable<Uint8Array> & {
          cancel: () => void
        })
      | undefined

    try {
      const res = await next.fetch('/partial?stream=1', {
        headers: {
          'user-agent': 'MyBot',
        },
        signal: abortController.signal,
      })

      expect(res.status).toBe(200)
      // The deployment proxy consumes this internal header.
      if (!isNextDeploy) {
        expect(res.headers.get('x-nextjs-postponed')).toBeNull()
      }
      expect(res.body).not.toBeNull()

      body = res.body! as unknown as AsyncIterable<Uint8Array> & {
        cancel: () => void
      }
      let initialHtml = ''

      for await (const chunk of body) {
        initialHtml += Buffer.from(chunk).toString()
        if (initialHtml.includes('dynamic-fallback')) {
          break
        }
      }

      expect(initialHtml).toContain('<title>dynamic title</title>')
      expect(initialHtml).toContain('dynamic-fallback')
      expect(initialHtml).not.toContain('dynamic-content')
    } finally {
      abortController.abort()
      body?.cancel()
    }
  })

  it('should use the PPR shell for a default HTML-limited bot excluded by the custom pattern', async () => {
    const res = await next.fetch('/partial?stream=delay', {
      headers: {
        'user-agent': 'Discordbot',
      },
    })

    expect(res.status).toBe(200)
    if (!isNextDeploy) {
      expect(res.headers.get('x-nextjs-postponed')).toBe('1')
    }

    const $ = cheerio.load(await res.text())
    expect($('head title').length).toBe(0)
    expect($('body title').text()).toBe('dynamic title')
    expect($('#dynamic-content').text()).toBe('dynamic content')
  })

  it('should use the PPR shell with streamed metadata for a DOM-capable bot', async () => {
    const res = await next.fetch('/partial?stream=delay', {
      headers: {
        'user-agent': 'Googlebot',
      },
    })

    expect(res.status).toBe(200)
    if (!isNextDeploy) {
      expect(res.headers.get('x-nextjs-postponed')).toBe('1')
    }

    const $ = cheerio.load(await res.text())
    expect($('head title').length).toBe(0)
    expect($('body title').text()).toBe('dynamic title')
    expect($('#dynamic-content').text()).toBe('dynamic content')
  })
}

describeCacheComponents.each([false, true])(
  'metadata streaming with a custom bot list (parallelRouteMetadata: %s)',
  (parallelRouteMetadata) => {
    runCustomBotTests(parallelRouteMetadata)
  }
)
;(isNextDev ? describe.skip : describe)(
  'metadata streaming with Cache Components and a built-in bot in the custom pattern',
  () => {
    const { next, isNextDeploy } = nextTestSetup({
      files: __dirname,
      overrideFiles: {
        'next.config.js': `
          module.exports = {
            cacheComponents: true,
            htmlLimitedBots: /MyBot|Discordbot/i,
          }
        `,
      },
    })

    it('should block metadata while continuing to stream the body for the included built-in HTML-limited bot', async () => {
      const abortController = new AbortController()
      let body:
        | (AsyncIterable<Uint8Array> & {
            cancel: () => void
          })
        | undefined

      try {
        const res = await next.fetch('/partial?stream=1', {
          headers: {
            'user-agent': 'Discordbot',
          },
          signal: abortController.signal,
        })

        expect(res.status).toBe(200)
        if (!isNextDeploy) {
          expect(res.headers.get('x-nextjs-postponed')).toBeNull()
        }
        expect(res.body).not.toBeNull()

        body = res.body! as unknown as AsyncIterable<Uint8Array> & {
          cancel: () => void
        }
        let initialHtml = ''

        for await (const chunk of body) {
          initialHtml += Buffer.from(chunk).toString()
          if (initialHtml.includes('dynamic-fallback')) {
            break
          }
        }

        expect(initialHtml).toContain('<title>dynamic title</title>')
        expect(initialHtml).toContain('dynamic-fallback')
        expect(initialHtml).not.toContain('dynamic-content')
      } finally {
        abortController.abort()
        body?.cancel()
      }
    })
  }
)

describeCacheComponents(
  'metadata streaming with an oversized bot pattern',
  () => {
    const { next } = nextTestSetup({
      files: __dirname,
      overrideFiles: {
        // The pattern must exceed the largest `htmlLimitedBots` pattern the
        // deployment adapter's matcher accepts (4096 UTF-8 bytes for the Vercel
        // adapter). `é` is 2 bytes, so this is about 4.2 KB. If an adapter
        // raises its limit, grow the pattern; the capability log below makes
        // that failure explicit.
        'next.config.js': `
        module.exports = (phase, { defaultConfig }) => {
          if (defaultConfig.adapterPath) {
            const adapterModule = require(defaultConfig.adapterPath)
            const adapter = adapterModule.default ?? adapterModule
            const getCapabilities = adapter.getCapabilities
            const logCapabilities = (capabilities) => {
              console.log(
                'HTML_LIMITED_BOT_PRERENDERS_CAPABILITY: ' +
                  (capabilities?.supportsHtmlLimitedBotPrerenders === true)
              )
            }
            if (typeof getCapabilities === 'function') {
              adapter.getCapabilities = (context) => {
                const capabilities = getCapabilities.call(adapter, context)
                logCapabilities(capabilities)
                return capabilities
              }
            } else {
              logCapabilities()
            }
          }
          return {
            cacheComponents: true,
            htmlLimitedBots: new RegExp('MyBot|' + 'é'.repeat(2100)),
          }
        }
      `,
      },
    })

    it('preserves the per-route bot bypass when the deployment matcher cannot fit the pattern', async () => {
      if (process.env.NEXT_ENABLE_ADAPTER === '1') {
        const declarations = [
          ...next.cliOutput.matchAll(
            /HTML_LIMITED_BOT_PRERENDERS_CAPABILITY: (true|false)/g
          ),
        ]
        // The adapter must decline the pattern so Next.js keeps the per-route
        // user-agent bypass.
        expect(declarations.at(-1)?.[1]).toBe('false')
      }

      const warm = await next.fetch('/fully-static')
      expect(warm.status).toBe(200)
      await warm.text()
      const response = await next.fetch('/fully-static', {
        headers: { 'user-agent': 'MyBot' },
      })
      expect(response.status).toBe(200)
      const $ = cheerio.load(await response.text())
      expect($('head title').text()).toBe('fully static')
      if (await gate((conditions) => conditions.vercel)) {
        expect(response.headers.get('x-vercel-cache')).toBe('BYPASS')
      }
    })
  }
)
