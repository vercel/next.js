/* eslint-disable jest/no-standalone-expect */
import { nextTestSetup } from 'e2e-utils'
import { MIGRATION_GUIDE_URL, page, WARNING_MESSAGE } from './test-utils'

const itif = (condition: boolean) => (condition ? it : it.skip)

;(process.env.IS_TURBOPACK_TEST ? describe : describe.skip)(
  'config-turbopack',
  () => {
    describe('when turbopack is auto selected', () => {
      describe('when webpack is configured but Turbopack is not', () => {
        const { next, isNextDev, isNextStart } = nextTestSetup({
          skipStart: Boolean(process.env.NEXT_TEST_MODE === 'start'),
          turbo: false,
          env: {
            TURBOPACK: 'auto',
          },
          files: {
            ...page,
            'next.config.js': `
          module.exports = {
            webpack: (config) => {
              return config
            },
          }
        `,
          },
        })

        itif(isNextDev)('warns', async () => {
          if (next)
            try {
              await next.render('/')
            } catch (e) {
              // we expect an error but this is the only way to get the server to crash
            }

          expect(next.cliOutput).toContain(WARNING_MESSAGE)
          expect(next.cliOutput).toContain(MIGRATION_GUIDE_URL)
        })
        itif(isNextStart)('errors', async () => {
          const { exitCode, cliOutput } = await next.build()
          expect(exitCode).toBe(1)
          expect(cliOutput).toContain(WARNING_MESSAGE)
          expect(cliOutput).toContain(MIGRATION_GUIDE_URL)
        })
      })
    })

    describe('when turbopack is explicitly configured', () => {
      describe('when webpack is configured but Turbopack is not', () => {
        const { next } = nextTestSetup({
          files: {
            ...page,
            'next.config.js': `
              module.exports = {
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
    })
  }
)
