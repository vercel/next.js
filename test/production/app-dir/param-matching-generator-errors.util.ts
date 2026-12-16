import { FileRef, nextTestSetup } from 'e2e-utils'
import { join } from 'path'

export function setupParamMatchingGeneratorErrors() {
  const fixture = join(__dirname, 'param-matching-generator-errors')
  const { next } = nextTestSetup({
    files: {
      app: new FileRef(join(fixture, 'app')),
      'next.config.ts': new FileRef(join(fixture, 'next.config.ts')),
    },
    skipStart: true,
  })

  afterEach(async () => {
    await next.stop()
  })

  async function buildRoute(route: string) {
    const { exitCode, cliOutput } = await next.build({
      args: ['--debug-build-paths', `app/[lang]/${route}/[slug]/page.tsx`],
    })
    expect(exitCode).toBe(1)
    return cliOutput
  }

  return buildRoute
}

export function testUnavailableAPIs(cases: [route: string, api: string][]) {
  const buildRoute = setupParamMatchingGeneratorErrors()

  it.each(cases)(
    'names the matching generator when %s is unavailable',
    async (route, api) => {
      const output = await buildRoute(route)
      expect(output).toContain(
        `Route /[lang]/${route}/[slug] used \`${api}\` inside \`unstable_generateParamMatching\`. This is not supported because \`unstable_generateParamMatching\` runs at build time`
      )
    }
  )
}
