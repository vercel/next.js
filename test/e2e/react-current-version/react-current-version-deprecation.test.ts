import { isReact18, nextTestSetup, isNextDev } from 'e2e-utils'
import { join } from 'path'
import { retry } from 'next-test-utils'

const react18DeprecationWarning =
  'React 18 support is deprecated in Next.js 16 and will be removed in Next.js 17. Please upgrade to React 19. Learn more: https://nextjs.org/docs/messages/react-version'

describe('react-current-version', () => {
  // This block asserts local build and server CLI output.
  // @force-gate !deploy
  describe('React 18 deprecation warning', () => {
    const { next } = nextTestSetup({
      files: join(__dirname, 'app'),
      skipStart: true,
    })

    if (isNextDev) {
      it('warns during next dev only when using React 18', async () => {
        await next.start()
        await retry(() => {
          expect(next.cliOutput).toContain('Running next.config')
        })

        const warningCount =
          next.cliOutput.split(react18DeprecationWarning).length - 1
        expect(warningCount).toBe(isReact18 ? 1 : 0)
      })
    } else {
      it('warns during next build only when using React 18 but not during next start', async () => {
        const buildResult = await next.build()
        const warningCount =
          buildResult.cliOutput.split(react18DeprecationWarning).length - 1
        expect(warningCount).toBe(isReact18 ? 1 : 0)

        const outputIndex = next.cliOutput.length
        await next.start()
        expect(next.cliOutput.slice(outputIndex)).not.toContain(
          react18DeprecationWarning
        )
      })
    }
  })
})
