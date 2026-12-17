import execa from 'execa'
import { isNextDev, nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

const BLOG_URL =
  'https://nextjs.org/blog/deprecating-webpack-support-as-nextjs-moves-to-turbopack'
const EXPECTED_WEBPACK_WARNING = `\`--webpack\` is deprecated and webpack support will be removed in Next.js 17. Please migrate to Turbopack. Learn more: ${BLOG_URL}`
const EXPECTED_CUSTOM_WEBPACK_WARNING = `\`--custom-webpack\` is deprecated and webpack support will be removed in Next.js 17. Please migrate to Turbopack. Learn more: ${BLOG_URL}`
const EXPECTED_CUSTOM_SERVER_WARNING = `The \`webpack\` option is deprecated and webpack support will be removed in Next.js 17. Please migrate to Turbopack. Learn more: ${BLOG_URL}`

const cleanBundlerEnv = {
  IS_TURBOPACK_TEST: '',
  TURBOPACK: '',
  IS_WEBPACK_TEST: '',
  NEXT_RSPACK: '',
  NEXT_TEST_USE_RSPACK: '',
}

describe('webpack-deprecation-warning', () => {
  // @force-gate webpack
  describe('with --webpack flag', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      buildCommand: 'pnpm next build --webpack',
      startCommand: isNextDev ? 'pnpm next dev --webpack' : 'pnpm next start',
    })

    it('emits a deprecation warning linking to the blog post', async () => {
      const html = await next.render('/')
      expect(html).toContain('hello world')

      await retry(() => {
        expect(next.cliOutput).toContain(EXPECTED_WEBPACK_WARNING)
      })

      const occurrences =
        next.cliOutput.split(EXPECTED_WEBPACK_WARNING).length - 1
      expect(occurrences).toBe(1)
    })
  })

  // Local CLI flag matrix assertions cannot be exercised in deploy mode.
  // @force-gate !deploy
  describe('CLI flag variations', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      skipStart: true,
    })

    it('warns once on next typegen --webpack', async () => {
      const result = await next.runCommand(['typegen', '--webpack'], {
        env: cleanBundlerEnv,
      })
      expect(result.exitCode).toBe(0)
      const output = result.stdout + result.stderr
      expect(output).toContain(EXPECTED_WEBPACK_WARNING)
      expect(output.split(EXPECTED_WEBPACK_WARNING).length - 1).toBe(1)
    })

    it('does not warn on next typegen without --webpack', async () => {
      const result = await next.runCommand(['typegen'], {
        env: cleanBundlerEnv,
      })
      expect(result.exitCode).toBe(0)
      const output = result.stdout + result.stderr
      expect(output).not.toContain(BLOG_URL)
    })

    it('warns on next build --custom-webpack', async () => {
      const result = await next.runCommand(['build', '--custom-webpack'], {
        env: cleanBundlerEnv,
      })
      const output = result.stdout + result.stderr
      expect(output).toContain(EXPECTED_CUSTOM_WEBPACK_WARNING)
      expect(output.split(EXPECTED_CUSTOM_WEBPACK_WARNING).length - 1).toBe(1)
    })

    it('does not warn when conflicting bundler flags are passed', async () => {
      const result = await next.runCommand(
        ['build', '--webpack', '--turbopack'],
        {
          env: cleanBundlerEnv,
        }
      )
      expect(result.exitCode).not.toBe(0)
      const output = result.stdout + result.stderr
      expect(output).toContain('Multiple bundler flags set:')
      expect(output).not.toContain(BLOG_URL)
    })

    it('warns once when custom server passes webpack: true', async () => {
      const env = { ...process.env }
      delete env.IS_TURBOPACK_TEST
      delete env.TURBOPACK
      delete env.IS_WEBPACK_TEST
      delete env.NEXT_RSPACK
      delete env.NEXT_TEST_USE_RSPACK

      const result = await execa(
        process.execPath,
        [
          '-e',
          `const next = require('next'); next({ dev: false, dir: process.cwd(), webpack: true }); next({ dev: false, dir: process.cwd(), webpack: true });`,
        ],
        { cwd: next.testDir, env, extendEnv: false, reject: false }
      )
      expect(result.exitCode).toBe(0)
      const output = result.stdout + result.stderr
      expect(output).toContain(EXPECTED_CUSTOM_SERVER_WARNING)
      expect(output.split(EXPECTED_CUSTOM_SERVER_WARNING).length - 1).toBe(1)
    })
  })
})
