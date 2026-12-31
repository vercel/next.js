import { nextTestSetup } from 'e2e-utils'

// Turbopack builds collect page data while `tsc` is still running. This must
// not be observable in the output or in how a build fails.
describe('type-check-overlap', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  const typeError = `export const value: string = 1\n`
  const pageDataError = `
    throw new Error('page data error')
    export function GET() {}
  `

  it('should report finishing the type check before collecting page data', async () => {
    const { exitCode, cliOutput } = await next.build()
    expect(exitCode).toBe(0)

    const steps = [
      'Running TypeScript',
      'Finished TypeScript',
      'Collecting page data',
      'Generating static pages',
    ]
    const positions = steps.map((step) => cliOutput.indexOf(step))
    expect(positions).not.toContain(-1)
    expect(positions).toEqual([...positions].sort((a, b) => a - b))
  })

  it('should not generate static pages when there is a type error', async () => {
    await next.patchFile('type-error.ts', typeError, async () => {
      const { exitCode, cliOutput } = await next.build()
      expect(exitCode).toBe(1)
      expect(cliOutput).toContain('Failed to type check')
      expect(cliOutput).not.toContain('Generating static pages')
    })
  })

  it('should fail when collecting page data fails', async () => {
    await next.patchFile('app/broken/route.ts', pageDataError, async () => {
      const { exitCode, cliOutput } = await next.build()
      expect(exitCode).toBe(1)
      expect(cliOutput).toContain('page data error')
      expect(cliOutput).toContain('Finished TypeScript')
      expect(cliOutput).toContain('Failed to collect page data for /broken')
    })
  })

  it('should report type errors when collecting page data fails too', async () => {
    await next.patchFile('type-error.ts', typeError, async () => {
      await next.patchFile('app/broken/route.ts', pageDataError, async () => {
        const { exitCode, cliOutput } = await next.build()
        expect(exitCode).toBe(1)
        expect(cliOutput).toContain('Failed to type check')
        expect(cliOutput).not.toContain(
          'Failed to collect page data for /broken'
        )
      })
    })
  })
})
