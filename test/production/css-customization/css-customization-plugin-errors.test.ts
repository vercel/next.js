import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import { postcssPluginDeps } from './postcss-plugin-deps'

const BUILD_FAILURE_RE = /Build failed because of (webpack|Rspack) errors/

describe('CSS Customization', () => {
  ;(process.env.IS_TURBOPACK_TEST ? describe.skip : describe)(
    'production mode',
    () => {
      describe('Bad CSS Customization Array (1)', () => {
        const { next } = nextTestSetup({
          files: path.join(
            __dirname,
            'css-fixtures/bad-custom-configuration-arr-1'
          ),
          skipStart: true,
          dependencies: postcssPluginDeps,
        })

        it('should fail the build', async () => {
          await next.build()

          expect(next.cliOutput).toMatch(
            /A PostCSS Plugin was passed as an array but did not provide its configuration \('postcss-trolling'\)/
          )
          expect(next.cliOutput).toMatch(BUILD_FAILURE_RE)
        })
      })

      describe('Bad CSS Customization Array (2)', () => {
        const { next } = nextTestSetup({
          files: path.join(
            __dirname,
            'css-fixtures/bad-custom-configuration-arr-2'
          ),
          skipStart: true,
          dependencies: postcssPluginDeps,
        })

        it('should fail the build', async () => {
          await next.build()

          expect(next.cliOutput).toMatch(
            /Error: Your PostCSS configuration for 'postcss-trolling' cannot have null configuration./
          )
          expect(next.cliOutput).toMatch(
            /To disable 'postcss-trolling', pass false, otherwise, pass true or a configuration object./
          )
          expect(next.cliOutput).toMatch(BUILD_FAILURE_RE)
        })
      })

      describe('Bad CSS Customization Array (3)', () => {
        const { next } = nextTestSetup({
          files: path.join(
            __dirname,
            'css-fixtures/bad-custom-configuration-arr-3'
          ),
          skipStart: true,
          dependencies: postcssPluginDeps,
        })

        it('should fail the build', async () => {
          await next.build()

          expect(next.cliOutput).toMatch(
            /A PostCSS Plugin must be provided as a string. Instead, we got: '5'/
          )
          expect(next.cliOutput).toMatch(BUILD_FAILURE_RE)
        })
      })

      describe('Bad CSS Customization Array (4)', () => {
        const { next } = nextTestSetup({
          files: path.join(
            __dirname,
            'css-fixtures/bad-custom-configuration-arr-4'
          ),
          skipStart: true,
          dependencies: postcssPluginDeps,
        })

        it('should fail the build', async () => {
          await next.build()

          expect(next.cliOutput).toMatch(
            /An unknown PostCSS plugin was provided \(5\)/
          )
          expect(next.cliOutput).toMatch(BUILD_FAILURE_RE)
        })
      })

      describe('Bad CSS Customization Array (7)', () => {
        const { next } = nextTestSetup({
          files: path.join(
            __dirname,
            'css-fixtures/bad-custom-configuration-arr-7'
          ),
          skipStart: true,
          dependencies: postcssPluginDeps,
        })

        it('should fail the build', async () => {
          await next.build()

          expect(next.cliOutput).toMatch(
            /A PostCSS Plugin was passed as an array but did not provide its configuration \('postcss-trolling'\)/
          )
          expect(next.cliOutput).toMatch(BUILD_FAILURE_RE)
        })
      })
    }
  )
})
