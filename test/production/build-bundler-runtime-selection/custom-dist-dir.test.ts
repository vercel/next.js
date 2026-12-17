import { nextTestSetup, isNextStart } from 'e2e-utils'

// See build-bundler-runtime-selection.test.ts. The same check with a non-default
// `distDir`.
const EXTERNAL_TITLE = /<title[^>]*>external-head-title<\/title>/

;(isNextStart ? describe : describe.skip)(
  'build-bundler-runtime-selection custom distDir',
  () => {
    const { next } = nextTestSetup({
      files: __dirname,
      skipStart: true,
    })

    beforeAll(async () => {
      await next.patchFile('next.config.js', (content) =>
        content.replace(
          "output: 'standalone',",
          "output: 'standalone',\n  distDir: 'custom-dist',"
        )
      )
      const { exitCode } = await next.build()
      if (exitCode !== 0) {
        throw new Error(`Failed to build next: ${exitCode}`)
      }
    })

    afterAll(async () => {
      await next.stop()
    })

    it('selects the build bundler when an App Router route loads first', async () => {
      await next.start({ skipBuild: true, env: { TURBOPACK: '' } })
      const route = await next.fetch('/route-first')
      expect(await route.text()).toBe('function')
      expect(await next.render('/')).toMatch(EXTERNAL_TITLE)
    })
  }
)
