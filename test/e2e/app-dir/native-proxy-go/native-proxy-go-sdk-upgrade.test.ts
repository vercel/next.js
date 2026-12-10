import { nextTestSetup } from 'e2e-utils'
import stripAnsi from 'strip-ansi'
import { expectProxyGoError } from '../native-proxy-go.util'

// This simulates an existing local app with its old generated go.mod committed.
// @force-gate turbopack && !deploy
describe.each(['with Config', 'without Config'])(
  'native-proxy-go SDK upgrade %s',
  (variant) => {
    const { next, isNextDev } = nextTestSetup({
      files: __dirname,
      skipStart: true,
    })

    it('highlights the legacy import and points to the new module path', async () => {
      const proxy = await next.readFile('proxy.go')
      const config =
        variant === 'with Config'
          ? '\nvar Config = proxy.Config{Matcher: []proxy.Matcher{{Source: "/native-proxy/:path*"}}}\n'
          : ''
      await next.patchFile(
        'proxy.go',
        proxy.replace('"nextjs.org/go/proxy"', '"next/go/proxy"') + config
      )
      const goMod = await next.readFile('go.mod')
      await next.patchFile(
        'go.mod',
        `${goMod.trimEnd()}\n\nrequire next/go v0.0.0\n\nreplace next/go => ./node_modules/next/go\n`
      )

      await expectProxyGoError(
        next,
        isNextDev,
        'Import `next/go/proxy` is no longer supported. Use `nextjs.org/go/proxy` instead.'
      )
      if (isNextDev) {
        // Even though the error is raised during config analysis, its code frame
        // must point at the import rather than the valid Config declaration.
        expect(stripAnsi(next.cliOutput)).toMatch(/\|\s*"next\/go\/proxy"/)
      }
    }, 240_000)
  }
)
