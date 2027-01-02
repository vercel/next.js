import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// Webpack specific: `experiments.cacheUnaffected` retains every previous
// compilation in dev (see https://github.com/vercel/next.js/issues/103755).
;(process.env.IS_TURBOPACK_TEST ? describe.skip : describe)(
  'webpack experiments.cacheUnaffected in development',
  () => {
    const { next } = nextTestSetup({
      files: __dirname,
    })

    it('should disable cacheUnaffected in dev to avoid retaining compilations', async () => {
      const html = await next.render('/')
      expect(html).toContain('hello world')

      await retry(async () => {
        expect(next.cliOutput).toContain('__CACHE_UNAFFECTED__ dev=true')
      })
      expect(next.cliOutput).toContain(
        '__CACHE_UNAFFECTED__ dev=true isServer=false value=false'
      )
      expect(next.cliOutput).not.toContain('dev=true isServer=false value=true')
      expect(next.cliOutput).not.toContain('dev=true isServer=true value=true')
    })
  }
)
