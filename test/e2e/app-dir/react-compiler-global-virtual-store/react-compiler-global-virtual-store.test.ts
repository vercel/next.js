import fs from 'fs-extra'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// Detecting the global virtual store is a Turbopack feature, and the store is
// outside of the project directory that gets deployed.
// @force-gate turbopack && !deploy
describe('react compiler with a global virtual store', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    // `pnpm-workspace.yaml` puts the virtual store next to this directory.
    subDir: 'project',
    dependencies: {
      'babel-plugin-react-compiler': '0.0.0-experimental-1371fcb-20260227',
    },
  })

  // Regression test for https://github.com/vercel/next.js/issues/102824. The
  // `react-compiler-additional-root` suite only has the Babel plugin outside of
  // the project. Here `next`, which the plugin is resolved from, is too.
  it('compiles when next and the plugin are outside of the project', async () => {
    const virtualStore = await fs.realpath(
      path.join(next.testDir, '../virtual-store')
    )
    const nextPackage = await fs.realpath(
      path.join(next.testDir, 'node_modules/next')
    )
    expect(path.relative(virtualStore, nextPackage)).not.toStartWith('..')

    const browser = await next.browser('/')
    expect(await browser.eval('window.staticChildRenders')).toBe(1)

    await browser.elementByCss('#increment').click()
    await retry(async () => {
      expect(await browser.elementByCss('#increment').text()).toBe('1')
    })
    expect(await browser.eval('window.staticChildRenders')).toBe(1)
  })
})
