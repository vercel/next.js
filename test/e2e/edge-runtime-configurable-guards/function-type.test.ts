import { isNextStart } from 'e2e-utils'
import { setupProduction } from './production'

describe('Edge runtime configurable guards', () => {
  ;(isNextStart ? describe : describe.skip)('production mode', () => {
    const { next, isTurbopack, skipped } = setupProduction()
    if (skipped) return

    describe.each([
      {
        title: 'Edge API',
        url: '/api/route',
        apiContent: `
          export default async function handler(request) {
            return Response.json({ result: (() => {}) instanceof Function })
          }
          export const config = { runtime: 'edge' }
        `,
        middlewareContent: null as string | null,
      },
      {
        title: 'Middleware',
        url: '/',
        apiContent: null as string | null,
        middlewareContent: `
          import { NextResponse } from 'next/server'
          import { returnTrue } from 'lib'
          export default async function () {
            (() => {}) instanceof Function
            return NextResponse.next()
          }
        `,
      },
    ])(
      '$title with use of Function as a type',
      ({ url, apiContent, middlewareContent }) => {
        // unstable_allowDynamic configuration is not supported in Turbopack.
        ;(isTurbopack ? it.skip : it)(
          'build and does not warn at runtime',
          async () => {
            if (apiContent)
              await next.patchFile('pages/api/route.js', apiContent)
            if (middlewareContent)
              await next.patchFile('middleware.js', middlewareContent)

            const outputIndex = next.cliOutput.length
            const { exitCode } = await next.build()
            // eslint-disable-next-line jest/no-standalone-expect
            expect(exitCode).toBe(0)
            const buildOutput = next.cliOutput.slice(outputIndex)

            // eslint-disable-next-line jest/no-standalone-expect
            expect(buildOutput).not.toContain(`Build failed`)

            await next.start({ skipBuild: true })
            const startIndex = next.cliOutput.length

            const res = await next.fetch(url)
            // eslint-disable-next-line jest/no-standalone-expect
            expect(res.status).toBe(200)
            // eslint-disable-next-line jest/no-standalone-expect
            expect(next.cliOutput.slice(startIndex)).not.toContain(`warn`)
            // eslint-disable-next-line jest/no-standalone-expect
            expect(next.cliOutput.slice(startIndex)).not.toContain(
              `Dynamic Code Evaluation (e. g. 'eval', 'new Function') not allowed in Edge Runtime`
            )
            await next.stop()
          }
        )
      }
    )
  })
})
