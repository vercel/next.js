import { isNextDev, nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// @force-gate webpack
describe('--custom-webpack without a webpack dependency', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    dependencies: {},
    buildCommand: 'pnpm next build --custom-webpack',
    startCommand: isNextDev
      ? 'pnpm next dev --custom-webpack'
      : 'pnpm next start',
    skipStart: true,
  })

  it('reports how to install webpack', async () => {
    await next.start().catch(() => {})
    await retry(() => {
      expect(next.cliOutput).toContain(
        '`--custom-webpack` requires webpack to be installed in your project'
      )
    })
  }, 240_000)
})

// @force-gate webpack
describe('--webpack without a webpack dependency', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    dependencies: {},
    buildCommand: 'pnpm next build --webpack',
    startCommand: isNextDev ? 'pnpm next dev --webpack' : 'pnpm next start',
  })

  it('uses bundled webpack without requiring a project webpack installation', async () => {
    const html = await next.render('/')
    expect(html).toContain('original module')
  })
})
