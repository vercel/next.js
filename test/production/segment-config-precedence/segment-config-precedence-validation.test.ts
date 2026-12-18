import { FileRef, nextTestSetup } from 'e2e-utils'

describe('segment-config validation', () => {
  // Turbopack rejects unequal sibling fetchCache values when merging parallel
  // route configs at build time. Webpack builds this fixture without that check.
  // @force-gate turbopack
  describe('sibling fetchCache validation', () => {
    const { next } = nextTestSetup({
      files: {
        'app/layout.tsx': new FileRef(`${__dirname}/app/layout.tsx`),
        'app/sibling-fetch-cache': new FileRef(
          `${__dirname}/app/sibling-fetch-cache`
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
      expect(cliOutput).toContain(
        'Sibling segment configs have conflicting values for fetchCache'
      )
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
