import fs from 'fs-extra'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import { listClientChunks } from 'next-test-utils'

// Verifies that a minimal Turbopack App Router production build prunes unused
// browser runtime helpers, dropped modern-baseline polyfills, and unused
// Next.js framework constants while keeping required runtime behavior intact.
// @force-gate turbopack
describe('turbopack-runtime-pruning', () => {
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
    it('prunes unused browser runtime helpers, polyfills, and dead Next.js constants in production chunks', async () => {
      const distDir = path.join(next.testDir, next.distDir)
      const staticBundleBasenames = (await listClientChunks(distDir)).filter(
        (p) => p.endsWith('.js')
      )
      expect(staticBundleBasenames.length).toBeGreaterThan(0)

      let staticBundles = ''
      for (const basename of staticBundleBasenames) {
        staticBundles += await fs.readFile(path.join(distDir, basename), 'utf8')
      }

      // Unused capability-gated browser runtime helpers
      expect(staticBundles).not.toContain('MODULE_NOT_FOUND')
      expect(staticBundles).not.toContain('importScripts')
      expect(staticBundles).not.toContain('HMR update')
      expect(staticBundles).not.toContain('Unexpected use of runtime require')
      expect(staticBundles).not.toContain(
        'dynamic usage of require is not supported'
      )

      // Pruned @next/polyfill-module entries vs retained URL.canParse
      expect(staticBundles).not.toContain('trimStart')
      expect(staticBundles).not.toContain('fromEntries')
      expect(staticBundles).toContain('canParse')

      // Dead server/webpack constants eliminated by client ESM tree-shaking
      expect(staticBundles).not.toContain('GSP_NO_RETURNED_VALUE')
      expect(staticBundles).not.toContain('WEBPACK_LAYERS')
      expect(staticBundles).not.toContain('ESLINT_DEFAULT_DIRS')
    })
  }
})
