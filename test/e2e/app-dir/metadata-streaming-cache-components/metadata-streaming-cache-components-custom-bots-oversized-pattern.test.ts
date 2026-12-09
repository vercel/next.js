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
