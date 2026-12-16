import { isNextDev, nextTestSetup } from 'e2e-utils'
import cheerio from 'cheerio'
import { gate } from 'next-test-utils'

const describeCacheComponents = isNextDev ? describe.skip : describe

describeCacheComponents(
  'metadata streaming with an oversized bot pattern',
  () => {
    const { next } = nextTestSetup({
      files: __dirname,
      overrideFiles: {
        // Keep `htmlLimitedBots` above the Vercel adapter's 5,120-byte limit
        // to exercise the per-route fallback. `MyBot|` plus 3,000 two-byte
        // `é` characters totals 6,006 UTF-8 bytes. If the adapter raises its
        // limit, the capability assertion below tells us to grow the pattern.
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
            htmlLimitedBots: new RegExp('MyBot|' + 'é'.repeat(3000)),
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
