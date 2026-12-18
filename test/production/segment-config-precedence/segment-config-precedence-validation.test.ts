import { FileRef, nextTestSetup } from 'e2e-utils'

describe('segment-config validation', () => {
  describe('sibling fetchCache validation', () => {
    const { next, isTurbopack } = nextTestSetup({
      nextConfig: { cacheComponents: false },
      files: {
        'app/layout.tsx': new FileRef(`${__dirname}/app/layout.tsx`),
        'app/sibling-fetch-cache': new FileRef(
          `${__dirname}/fixtures/sibling-fetch-cache`
        ),
        components: new FileRef(`${__dirname}/components`),
      },
      skipStart: true,
      // Turbopack reports this validation error as a fatal build error.
      allowRustPanics: true,
    })

    it('rejects unequal fetchCache values across parallel branches', async () => {
      const { exitCode, cliOutput } = await next.build()
      expect(exitCode).toBe(1)
      if (isTurbopack) {
        // The native check rejects the conflict before page data collection.
        expect(cliOutput).toContain(
          'Sibling segment configs have conflicting values for fetchCache'
        )
      } else {
        expect(cliOutput).toContain(
          'Route "/sibling-fetch-cache" has conflicting values for `fetchCache`'
        )
      }
    })
  })

  const conflicts: Array<{
    route: string
    key: string
    files: Record<string, FileRef>
    sources: string[]
    nativeConflict?: boolean
  }> = [
    {
      route: 'sibling-dynamic-layout',
      key: 'dynamic',
      nativeConflict: true,
      sources: ['sibling-dynamic-layout/page.jsx', '@slot/layout.jsx'],
      files: {
        'app/sibling-dynamic-layout': new FileRef(
          `${__dirname}/fixtures/sibling-dynamic-layout`
        ),
      },
    },
    {
      route: 'parallel-dynamic-params/[id]',
      key: 'dynamicParams',
      nativeConflict: true,
      sources: ['parallel-dynamic-params/[id]/page.jsx', '@slot/[id]/page.jsx'],
      files: {
        'app/parallel-dynamic-params': new FileRef(
          `${__dirname}/app/sibling-dynamic-params`
        ),
        'app/parallel-dynamic-params/@slot/[id]/page.jsx': new FileRef(
          `${__dirname}/fixtures/dynamic-params-true.jsx`
        ),
      },
    },
    {
      route: 'linear-dynamic-params/[id]',
      key: 'dynamicParams',
      sources: ['[id]/page.jsx', '[id]/layout.jsx'],
      files: {
        'app/linear-dynamic-params/[id]/page.jsx': new FileRef(
          `${__dirname}/app/sibling-dynamic-params/[id]/page.jsx`
        ),
        'app/linear-dynamic-params/[id]/layout.jsx': new FileRef(
          `${__dirname}/fixtures/dynamic-params-layout.jsx`
        ),
      },
    },
  ]

  describe.each(conflicts)('$route', (conflict) => {
    const { route, key, files, sources, nativeConflict = false } = conflict
    const { next, isTurbopack } = nextTestSetup({
      files: {
        'app/layout.tsx': new FileRef(`${__dirname}/app/layout.tsx`),
        components: new FileRef(`${__dirname}/components`),
        ...files,
      },
      // These legacy segment config options are not available with Cache Components.
      nextConfig: { cacheComponents: false },
      skipStart: true,
      // Turbopack reports native conflicts as fatal build errors.
      allowRustPanics: nativeConflict,
    })

    it(`rejects conflicting ${key} values`, async () => {
      const { exitCode, cliOutput } = await next.build()
      expect(exitCode).toBe(1)
      if (isTurbopack && nativeConflict) {
        expect(cliOutput).toContain(
          `Sibling segment configs have conflicting values for ${key}`
        )
        return
      }
      expect(cliOutput).toContain(
        `Route "/${route}" has conflicting values for \`${key}\``
      )
      const output = cliOutput.replace(/\\/g, '/')
      for (const source of sources) {
        expect(output).toContain(source)
      }
    })
  })

  describe('invalid maxDuration values', () => {
    const invalidValues = [
      ['negative', '-1'],
      ['fractional', '1.5'],
      ['nan', 'NaN'],
      ['infinity', 'Infinity'],
      ['string', '"10"'],
      ['null', 'null'],
      ['boolean', 'true'],
      ['object', '{}'],
      ['array', '[]'],
    ]
    const { next, isTurbopack } = nextTestSetup({
      files: `${__dirname}/fixtures/validation`,
      skipStart: true,
      overrideFiles: Object.fromEntries(
        invalidValues.map(([route, value]) => [
          `app/${route}/page.tsx`,
          `
            export const maxDuration = ${value}

            export default function Page() {
              return <p>hello world</p>
            }
          `,
        ])
      ),
    })

    it('validates all invalid maxDuration values in one build', async () => {
      const result = await next.build()
      expect(result.exitCode).toBe(1)
      expect(result.cliOutput).toContain('maxDuration')

      // Turbopack reports every invalid route. Webpack stops at the first
      // invalid segment config, so it only reports one of these routes.
      if (isTurbopack) {
        const output = result.cliOutput.replace(/\\/g, '/')
        for (const [route] of invalidValues) {
          expect(output).toContain(`app/${route}/page.tsx`)
        }
      } else {
        expect(result.cliOutput).toMatch(
          new RegExp(
            `Invalid segment configuration options detected for "/(${invalidValues
              .map(([route]) => route)
              .join('|')})"`
          )
        )
      }
    })
  })
})
