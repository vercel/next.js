import { nextTestSetup } from 'e2e-utils'

describe('segment-config validation', () => {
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
