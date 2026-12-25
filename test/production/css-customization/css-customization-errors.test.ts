import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import { postcssPluginDeps } from './postcss-plugin-deps'

const BUILD_FAILURE_RE = /Build failed because of (webpack|Rspack) errors/

describe('CSS Customization', () => {
  ;(process.env.IS_TURBOPACK_TEST ? describe.skip : describe)(
    'production mode',
    () => {
      describe('Bad CSS Customization Array (5)', () => {
        const { next } = nextTestSetup({
          files: path.join(
            __dirname,
            'css-fixtures/bad-custom-configuration-arr-5'
          ),
          skipStart: true,
          dependencies: postcssPluginDeps,
        })

        it('should fail the build', async () => {
          await next.build()

          expect(next.cliOutput).toMatch(
            /Your custom PostCSS configuration must export a `plugins` key./
          )
          expect(next.cliOutput).toMatch(BUILD_FAILURE_RE)
        })
      })

      describe('Bad CSS Customization Array (6)', () => {
        const { next } = nextTestSetup({
          files: path.join(
            __dirname,
            'css-fixtures/bad-custom-configuration-arr-6'
          ),
          skipStart: true,
          dependencies: postcssPluginDeps,
        })

        it('should fail the build', async () => {
          await next.build()

          expect(next.cliOutput).toMatch(
            /Your custom PostCSS configuration must export a `plugins` key./
          )
          expect(next.cliOutput).toMatch(BUILD_FAILURE_RE)
        })
      })

      describe('Bad CSS Customization Array (8)', () => {
        const { next } = nextTestSetup({
          files: path.join(
            __dirname,
            'css-fixtures/bad-custom-configuration-arr-8'
          ),
          skipStart: true,
          dependencies: postcssPluginDeps,
        })

        it('should fail the build', async () => {
          await next.build()

          expect(next.cliOutput).toMatch(
            /A PostCSS Plugin was passed as a function using require\(\), but it must be provided as a string/
          )
          expect(next.cliOutput).toMatch(BUILD_FAILURE_RE)
        })
      })

      describe('Bad CSS Customization Function', () => {
        const { next } = nextTestSetup({
          files: path.join(
            __dirname,
            'css-fixtures/bad-custom-configuration-func'
          ),
          skipStart: true,
          dependencies: postcssPluginDeps,
        })

        it('should fail the build', async () => {
          await next.build()

          expect(next.cliOutput).toMatch(
            /Your custom PostCSS configuration may not export a function/
          )
          expect(next.cliOutput).toMatch(BUILD_FAILURE_RE)
        })
      })
    }
  )
})
