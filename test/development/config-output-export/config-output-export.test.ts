import { nextTestSetup } from 'e2e-utils'
import { gate, retry } from 'next-test-utils'
import { reactDependencies } from '../config-output-export-test-utils'

describe('config-output-export', () => {
  describe('static homepage', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      dependencies: reactDependencies,
    })

    it('should work with static homepage', async () => {
      const response = await next.fetch('/')
      expect(response.status).toBe(200)
      expect(await response.text()).toContain(
        '<div id="__next">Hello World</div>'
      )
    })
  })

  describe('"i18n" config', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      dependencies: reactDependencies,
      overrideFiles: {
        'next.config.js': `module.exports = ${JSON.stringify({
          output: 'export',
          i18n: { locales: ['en'], defaultLocale: 'en' },
        })}`,
      },
    })

    it('should error with "i18n" config', async () => {
      await retry(async () => {
        expect(next.cliOutput).toContain(
          'Specified "i18n" cannot be used with "output: export".'
        )
      })
    })
  })

  describe('api routes function', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      dependencies: reactDependencies,
      overrideFiles: {
        'pages/api/wow.js': 'export default (_, res) => res.end("wow")',
      },
    })

    it('should error with api routes function', async () => {
      const response = await next.fetch('/api/wow')
      // Turbopack reports the check as an error issue, which every request
      // shows until it is fixed. Webpack only logs it.
      expect(response.status).toBe(
        (await gate((conditions) => conditions.turbopack)) ? 500 : 404
      )
      await retry(async () => {
        expect(next.cliOutput).toContain(
          'API Routes cannot be used with "output: export".'
        )
      })
    })
  })

  describe('middleware function', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      dependencies: reactDependencies,
      overrideFiles: {
        'middleware.js':
          'export function middleware(req) { console.log("[mw]",request.url) }',
      },
    })

    it('should error with middleware function', async () => {
      const response = await next.fetch('/api/mw')
      expect(response.status).toBe(404)
      expect(next.cliOutput).not.toContain('[mw]')
      await retry(async () => {
        expect(next.cliOutput).toContain(
          'Middleware cannot be used with "output: export".'
        )
      })
    })
  })
})
