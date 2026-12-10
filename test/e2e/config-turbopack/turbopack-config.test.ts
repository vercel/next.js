import { nextTestSetup } from 'e2e-utils'
import { page, WARNING_MESSAGE } from './test-utils'
;(process.env.IS_TURBOPACK_TEST ? describe : describe.skip)(
  'config-turbopack',
  () => {
    describe('when turbopack is auto selected', () => {
      testTurbopackConfig()
    })
    describe('when turbopack is explicitly configured', () => {
      testTurbopackConfig()
    })
  }
)

function testTurbopackConfig() {
  describe('when webpack is configured and config.turbopack is set', () => {
    const { next } = nextTestSetup({
      files: {
        ...page,
        'next.config.js': `
            module.exports = {
              turbopack: {},
              webpack: (config) => {
                return config
              },
            }
          `,
      },
    })

    it('does not warn', async () => {
      if (next) await next.render('/')
      expect(next.cliOutput).not.toContain(WARNING_MESSAGE)
    })
  })
}
