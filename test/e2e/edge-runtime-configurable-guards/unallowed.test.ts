import { isNextStart } from 'e2e-utils'
import { setupProduction, LIB_PATH, TELEMETRY_EVENT_NAME } from './production'

describe('Edge runtime configurable guards', () => {
  ;(isNextStart ? describe : describe.skip)('production mode', () => {
    const { next, isTurbopack, skipped } = setupProduction()
    if (skipped) return

    describe.each([
      {
        title: 'Edge API using lib',
        apiContent: `
          import { hasDynamic } from 'lib'
          export default async function handler(request) {
            await hasDynamic()
            return Response.json({ result: true })
          }
          export const config = {
            runtime: 'edge',
            unstable_allowDynamic: '/pages/**'
          }
        `,
        middlewareContent: null as string | null,
        libContent: `
          export async function hasDynamic() {
            eval('100')
          }
        `,
        // TODO: Re-enable when Turbopack applies the edge runtime transforms also
        // to code in node_modules.
        skip: isTurbopack,
      },
      {
        title: 'Middleware using lib',
        apiContent: null as string | null,
        middlewareContent: `
          import { NextResponse } from 'next/server'
          import { hasDynamic } from 'lib'
          export default async function () {
            await hasDynamic()
            return NextResponse.next()
          }
          export const config = {
            unstable_allowDynamic: '/pages/**'
          }
        `,
        libContent: `
          export async function hasDynamic() {
            eval('100')
          }
        `,
        // TODO: Re-enable when Turbopack applies the middleware dynamic code
        // evaluation transforms also to code in node_modules.
        skip: isTurbopack,
      },
    ])(
      '$title with unallowed, used dynamic code',
      ({ apiContent, middlewareContent, libContent, skip }) => {
        ;(skip ? it.skip : it)(
          'fails to build because of dynamic code evaluation',
          async () => {
            if (apiContent)
              await next.patchFile('pages/api/route.js', apiContent)
            if (middlewareContent)
              await next.patchFile('middleware.js', middlewareContent)
            if (libContent) await next.patchFile(LIB_PATH, libContent)

            const outputIndex = next.cliOutput.length
            await next.build()
            const buildOutput = next.cliOutput.slice(outputIndex)

            // eslint-disable-next-line jest/no-standalone-expect
            expect(buildOutput).toContain(
              `Dynamic Code Evaluation (e. g. 'eval', 'new Function', 'WebAssembly.compile') not allowed in Edge Runtime`
            )
            if (!isTurbopack) {
              // eslint-disable-next-line jest/no-standalone-expect
              expect(buildOutput).toContain(TELEMETRY_EVENT_NAME)
            }
          }
        )
      }
    )
  })
})
