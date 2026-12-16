import { FileRef, nextTestSetup } from 'e2e-utils'
import { join } from 'node:path'

export function describeNotFoundCoherence(
  cases: ReadonlyArray<
    readonly [fixture: string, closedRoute: string, openRoute: string | null]
  >
) {
  describe.each(cases)(
    'not-found parameter coherence: %s',
    (fixture, closedRoute, openRoute) => {
      const { next } = nextTestSetup({
        files: {
          app: new FileRef(join(__dirname, 'fixtures', fixture)),
          'app/layout.tsx': new FileRef(join(__dirname, 'app/layout.tsx')),
          'next.config.ts': new FileRef(join(__dirname, 'next.config.ts')),
        },
        skipStart: true,
      })

      it('rejects a parameter that is not explicitly closed in every route', async () => {
        const { exitCode, cliOutput } = await next.build()
        expect(exitCode).toBe(1)
        expect(cliOutput).toContain('Parameter "lang"')
        expect(cliOutput).toContain('must explicitly configure "not-found"')
        expect(cliOutput).toContain(closedRoute)
        if (openRoute !== null) {
          expect(cliOutput).toContain(openRoute)
        } else {
          expect(cliOutput).toContain('parallel branch')
        }
      })
    }
  )
}
