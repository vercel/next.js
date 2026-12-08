import { nextTestSetup } from 'e2e-utils'
import type { NextAdapter } from 'next'

type AdapterBuildContext = Parameters<NextAdapter['onBuildComplete']>[0]

export function describePrerenderBypassCapabilities(
  fixtureDir: string,
  cases: ReadonlyArray<{ mode: string; bots: boolean; methods: boolean }>
) {
  // The adapter output and legacy manifest serve different deployment paths.
  describe.each(cases)(
    'prerender bypass capabilities: $mode',
    ({ mode, bots, methods }) => {
      const { next } = nextTestSetup({
        files: fixtureDir,
        env: {
          NEXT_TEST_PRERENDER_BYPASS_CAPABILITIES: mode,
        },
      })

      it('emits opted-in rules and preserves the legacy manifest', async () => {
        const { outputs }: AdapterBuildContext = await next.readJSON(
          'build-complete.json'
        )
        const manifest = await next.readJSON('.next/prerender-manifest.json')
        expect(await next.readJSON('capability-calls.json')).toBe(1)
        expect(await next.readJSON('capability-config.json')).toEqual({
          htmlLimitedBots: 'MyHTMLLimitedBot',
          cacheComponents: true,
          modified: 'applied',
        })
        const botRule = {
          type: 'header',
          key: 'user-agent',
          value: '.*(?:MyHTMLLimitedBot).*',
        }
        const actionRules = [
          { type: 'header', key: 'next-action' },
          {
            type: 'header',
            key: 'content-type',
            value: 'multipart/form-data;.*',
          },
        ]

        const expectedConditions = [
          ...(methods ? [{ type: 'method', value: 'POST' }] : actionRules),
          ...(bots ? [] : [botRule]),
        ]

        for (const pathname of [
          '/static',
          '/ppr-shell',
          '/ppr-shell.rsc',
          '/blog/first',
          '/blog/[slug]',
          '/blog/[slug].rsc',
        ]) {
          const output = outputs.prerenders.find(
            (entry) => entry.pathname === pathname
          )
          expect(output).toBeDefined()
          expect(output.config.bypassFor).toEqual(expectedConditions)
          const legacyPathname = pathname.replace(/\.rsc$/, '')
          const legacyRoute =
            manifest.routes[legacyPathname] ??
            manifest.dynamicRoutes[legacyPathname]
          expect(legacyRoute.experimentalBypassFor).toEqual([
            ...actionRules,
            botRule,
          ])
        }

        const nonAppPageParents = new Set(
          [...outputs.pages, ...outputs.appRoutes].map((output) => output.id)
        )
        for (const output of outputs.prerenders) {
          if (nonAppPageParents.has(output.parentOutputId)) {
            const legacyRoute =
              manifest.routes[output.route] ??
              manifest.dynamicRoutes[output.route]
            expect(output.config.bypassFor).toEqual(
              legacyRoute?.experimentalBypassFor
            )
          }
          if (output.pathname.includes('.segments/')) {
            expect(output.config.bypassFor).toBeUndefined()
          }
        }
      })
    }
  )
}
