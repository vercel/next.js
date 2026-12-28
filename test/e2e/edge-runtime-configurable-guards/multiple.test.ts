import { isNextStart } from 'e2e-utils'
import { setupProduction, TELEMETRY_EVENT_NAME } from './production'

describe('Edge runtime configurable guards', () => {
  ;(isNextStart ? describe : describe.skip)('production mode', () => {
    const { next, isTurbopack, skipped } = setupProduction()
    if (skipped) return

    describe('Multiple functions with different configurations', () => {
      it('fails to build because of unallowed code', async () => {
        await next.patchFile(
          'middleware.js',
          `
          import { NextResponse } from 'next/server'

          export default () => {
            eval('100')
            return NextResponse.next()
          }
          export const config = {
            unstable_allowDynamic: '/middleware.js'
          }
        `
        )
        await next.patchFile(
          'pages/api/route.js',
          `
          export default async function handler(request) {
            eval('100')
            return Response.json({ result: true })
          }
          export const config = {
            runtime: 'edge',
            unstable_allowDynamic: '**/node_modules/lib/**'
          }
        `
        )

        const outputIndex = next.cliOutput.length
        const { exitCode } = await next.build()
        const buildOutput = next.cliOutput.slice(outputIndex)

        expect(exitCode).toBe(1)
        if (!isTurbopack) {
          expect(buildOutput).toContain(`./pages/api/route.js`)
        }
        expect(buildOutput).toContain(
          `Dynamic Code Evaluation (e. g. 'eval', 'new Function', 'WebAssembly.compile') not allowed in Edge Runtime`
        )
        if (!isTurbopack) {
          expect(buildOutput).toContain(`Used by default`)
          expect(buildOutput).toContain(TELEMETRY_EVENT_NAME)
        }
      })
    })
  })
})
