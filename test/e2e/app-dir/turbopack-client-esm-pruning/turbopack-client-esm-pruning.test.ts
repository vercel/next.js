import fs from 'fs-extra'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import { listClientChunks } from 'next-test-utils'

// Verifies that client ESM resolution, side-effect inference, and
// `'use turbopack: no side effects'` directives allow Turbopack to eliminate
// unused Next.js server/webpack constants from minimal production App Router
// client bundles.
// @force-gate turbopack
describe('turbopack-client-esm-pruning', () => {
  const { next, isNextStart } = nextTestSetup({
    files: __dirname,
  })

  it('renders a minimal page without client errors', async () => {
    const errors: string[] = []
    const browser = await next.browser('/', {
      beforePageLoad(page) {
        page.on('pageerror', (err) => errors.push(err.message))
      },
    })

    expect(await browser.elementByCss('p').text()).toBe('hello world')
    expect(errors).toEqual([])
  })

  if (isNextStart) {
    it('eliminates dead Next.js constants from production client chunks', async () => {
      const distDir = path.join(next.testDir, next.distDir)
      const staticBundleBasenames = (await listClientChunks(distDir)).filter(
        (p) => p.endsWith('.js')
      )
      expect(staticBundleBasenames.length).toBeGreaterThan(0)

      let staticBundles = ''
      for (const basename of staticBundleBasenames) {
        staticBundles += await fs.readFile(path.join(distDir, basename), 'utf8')
      }

      // Dead server/webpack constants eliminated by client ESM tree-shaking
      expect(staticBundles).not.toContain('GSP_NO_RETURNED_VALUE')
      expect(staticBundles).not.toContain('WEBPACK_LAYERS')
      expect(staticBundles).not.toContain('ESLINT_DEFAULT_DIRS')
    })
  }
})
