import { isNextStart } from 'e2e-utils'
import { setupProduction, LIB_PATH, TELEMETRY_EVENT_NAME } from './production'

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
            if ((() => false)()) {
              eval('100')
            }
            return Response.json({ result: true })
          }
          export const config = {
            runtime: 'edge',
            unstable_allowDynamic: '**'
          }
        `,
        middlewareContent: null as string | null,
        libContent: null as string | null,
      },
      {
        title: 'Middleware',
        url: '/',
        apiContent: null as string | null,
        middlewareContent: `
          import { NextResponse } from 'next/server'
          // populated with tests
          export default () => {
            if ((() => false)()) {
              eval('100')
            }
            return NextResponse.next()
          }
          export const config = {
            unstable_allowDynamic: '**'
          }
        `,
        libContent: null as string | null,
      },
      {
        title: 'Edge API using lib',
        url: '/api/route',
        apiContent: `
          import { hasUnusedDynamic } from 'lib'
          export default async function handler(request) {
            await hasUnusedDynamic()
            return Response.json({ result: true })
          }
          export const config = {
            runtime: 'edge',
            unstable_allowDynamic: '**/node_modules/lib/**'
          }
        `,
        middlewareContent: null as string | null,
        libContent: `
          export async function hasUnusedDynamic() {
            if ((() => false)()) {
              eval('100')
            }
          }
        `,
      },
      {
        title: 'Middleware using lib',
        url: '/',
        apiContent: null as string | null,
        middlewareContent: `
          import { NextResponse } from 'next/server'
          import { hasUnusedDynamic } from 'lib'
          // populated with tests
          export default async function () {
            await hasUnusedDynamic()
            return NextResponse.next()
          }
          export const config = {
            unstable_allowDynamic: '**/node_modules/lib/**'
          }
        `,
        libContent: `
          export async function hasUnusedDynamic() {
            if ((() => false)()) {
              eval('100')
            }
          }
        `,
      },
    ])(
      '$title with allowed, unused dynamic code',
      ({ url, apiContent, middlewareContent, libContent }) => {
        // unstable_allowDynamic configuration is not supported in Turbopack.
        ;(isTurbopack ? it.skip : it)(
          'build and does not warn at runtime',
          async () => {
            if (apiContent)
              await next.patchFile('pages/api/route.js', apiContent)
            if (middlewareContent)
              await next.patchFile('middleware.js', middlewareContent)
            if (libContent) await next.patchFile(LIB_PATH, libContent)

            const outputIndex = next.cliOutput.length
            const { exitCode } = await next.build()
            // eslint-disable-next-line jest/no-standalone-expect
            expect(exitCode).toBe(0)
            const buildOutput = next.cliOutput.slice(outputIndex)

            // eslint-disable-next-line jest/no-standalone-expect
            expect(buildOutput).not.toContain(`Build failed`)
            if (!isTurbopack) {
              // eslint-disable-next-line jest/no-standalone-expect
              expect(buildOutput).toContain(TELEMETRY_EVENT_NAME)
            }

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
