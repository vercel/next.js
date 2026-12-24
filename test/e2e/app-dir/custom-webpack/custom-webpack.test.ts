import { isNextDev, nextTestSetup } from 'e2e-utils'

const webpackVersions = ['5.98.0', '5.111.0']

for (const webpackVersion of webpackVersions) {
  // @force-gate webpack
  describe(`--custom-webpack with webpack ${webpackVersion}`, () => {
    const { next } = nextTestSetup({
      files: __dirname,
      dependencies: {
        webpack: webpackVersion,
      },
      env: {
        EXPECTED_WEBPACK_VERSION: webpackVersion,
      },
      buildCommand: 'pnpm next build --custom-webpack',
      startCommand: isNextDev
        ? 'pnpm next dev --custom-webpack'
        : 'pnpm next start',
    })

    it('uses project webpack during config evaluation and compilation', async () => {
      const $ = await next.render$('/')
      expect($('#webpack-version').text()).toBe(
        `custom plugin with webpack ${webpackVersion}`
      )
      expect($('#replacement-message').text()).toBe(
        'replaced by NormalModuleReplacementPlugin'
      )
    })
  })
}
