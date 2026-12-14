import {
  NON_CI_ENV,
  setupBuildCacheDefaultTest,
} from '../filesystem-cache-build-default.util'

// `experimental.turbopackFileSystemCacheForBuild` is enabled by default in all
// environments. It can be disabled explicitly with
// `turbopackFileSystemCacheForBuild: false`.
//
// This is a Turbopack + build (start) mode test. It runs `next build` with
// controlled local and CI environments and checks whether anything is written
// to `.next/cache/turbopack`.
// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// It likely mutates files in the isolated local fixture after setup.
// @force-gate !deploy
// @force-gate turbopack
// @force-gate start
describe('filesystem-cache build default', () => {
  const { next, getCacheSize, cleanBuildOutput, setConfig } =
    setupBuildCacheDefaultTest(__dirname)

  it('writes nothing when turbopackFileSystemCacheForBuild is false', async () => {
    await cleanBuildOutput()
    await setConfig({ turbopackFileSystemCacheForBuild: false })

    const { exitCode } = await next.build({ env: NON_CI_ENV })
    expect(exitCode).toBe(0)

    expect(await getCacheSize()).toBe(0)
  })
})
