import { nextTestSetup } from 'e2e-utils'
import { join } from 'path'
import stripAnsi from 'strip-ansi'
import matchedPathCases from './matched-path-cases.json'

// These CLI checks mutate the fixture and run multiple build commands.
// @force-gate turbopack && !deploy
describe('native route diagnostics', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })
  it.each(matchedPathCases.rejected)(
    'rejects $name in adapter builds',
    async ({ ids, diagnostic, adapterOnly }) => {
      // Adapter executables read x-matched-path as the Next.js server does,
      // which drops a leading /index from a static path, so /index/collide/docs
      // would select /collide/docs, a different handler than the one the
      // platform routed to. next start looks up the exact ID instead.
      const config = await next.readFile('next.config.ts')
      const source = `package route

import "net/http"

func GET(w http.ResponseWriter, r *http.Request) {}
`
      const build = () =>
        next.runCommand(['build', '--turbopack'], {
          env: {
            IS_WEBPACK_TEST: '',
            IS_TURBOPACK_TEST: '1',
            NEXT_RSPACK: '',
            NEXT_TEST_USE_RSPACK: '',
          },
        })
      try {
        for (const id of ids) await next.patchFile(`app${id}/route.go`, source)
        const selfHosted = await build()
        if (adapterOnly) {
          if (selfHosted.exitCode !== 0) throw new Error(selfHosted.cliOutput)
          expect(selfHosted.exitCode).toBe(0)
        } else {
          // General route validation rejects encoded dynamic-segment aliases
          // before next-api's Go-specific adapter checks, in either mode.
          expect(selfHosted.exitCode).not.toBe(0)
          expect(selfHosted.cliOutput).toContain(diagnostic)
        }
        await next.patchFile(
          'next.config.ts',
          config.replace(
            'experimental:',
            `adapterPath: ${JSON.stringify(join(next.testDir, 'capture-adapter.mjs'))},\n  experimental:`
          )
        )
        const result = await build()
        expect(result.exitCode).not.toBe(0)
        if (adapterOnly) {
          expect(result.cliOutput).toContain(
            'cannot be selected in adapter deployments'
          )
        }
        expect(stripAnsi(result.cliOutput)).toContain(diagnostic)
      } finally {
        await next.patchFile('next.config.ts', config)
        await next.deleteFile('app/collide')
        await next.deleteFile('app/index')
        await next.deleteFile('app/%69ndex')
      }
    }
  )
})
