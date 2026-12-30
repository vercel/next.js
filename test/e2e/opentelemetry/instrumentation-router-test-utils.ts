import { nextTestSetup, isNextDev } from 'e2e-utils'
import { retry } from 'next-test-utils'

export function runInstrumentationRouterTest(
  files: string,
  {
    app,
    src,
    pathname,
    text,
  }: {
    app: boolean
    src: boolean
    pathname: string
    text: string
  }
) {
  const curDir = app ? 'app' : 'pages'
  const oppositeDir = app ? 'pages' : 'app'

  const { next } = nextTestSetup({
    files,
    env: {
      NEXT_PUBLIC_SIMPLE_INSTRUMENT: '1',
    },
    packageJson: {
      scripts: {
        'setup-dir': `mv instrumentation-minimal.ts instrumentation.ts; rm -rf ${oppositeDir}${
          src
            ? `; mkdir src; mv ${curDir} src/; mv instrumentation.ts src/`
            : ''
        }`,
        dev: 'pnpm setup-dir && next dev',
        build: 'pnpm setup-dir && next build',
        start: 'next start',
      },
    },
    startCommand: `pnpm ${isNextDev ? 'dev' : 'start'}`,
    buildCommand: `pnpm build`,
    dependencies: require('./instrumentation/package.json').dependencies,
  })

  it('should start and serve correctly', async () => {
    const html = await next.render(pathname)
    expect(html).toContain(text)
    retry(() => {
      expect(next.cliOutput).toContain('instrumentation log')
    })
  })
}
