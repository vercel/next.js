import { nextTestSetup, type NextInstance } from 'e2e-utils'

type Prerender = (pathname: string) => ReturnType<NextInstance['build']>

export function runInstantValidationBuildTests(
  registerTests: (ctx: { next: NextInstance; prerender: Prerender }) => void
) {
  describe('instant-validation-build', () => {
    const { next, isNextStart, isTurbopack } = nextTestSetup({
      files: __dirname,
      skipStart: true,
    })

    if (!isNextStart) {
      it.skip('Build-time only test', () => {})
      return
    }
    if (!isTurbopack) {
      // TODO(instant-validation-build): snapshot tests for webpack
      it.skip('TODO: snapshot tests for webpack', () => {})
      return
    }

    const prerender = async (pathname: string) => {
      const args = [
        '--experimental-build-mode',
        'generate',
        '--debug-build-paths',
        `app${pathname}/page.tsx`,
      ]
      return await next.build({
        args,
        env: {
          NEXT_TEST_LOG_VALIDATION: '1',
        },
      })
    }

    beforeAll(async () => {
      const result = await next.build({
        args: ['--experimental-build-mode', 'compile'],
      })
      if (result.exitCode !== 0) {
        throw new Error(
          `Build exited with exit code ${result.exitCode}. CLI Output:\n\n${result.cliOutput}`
        )
      }
    })

    registerTests({ next, prerender })
  })
}
