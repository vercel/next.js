import fs from 'fs-extra'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import { listClientChunks } from 'next-test-utils'

// Verifies that a minimal Turbopack App Router production build prunes unused
// browser runtime helpers while keeping required runtime behavior intact.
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
    it('prunes unused browser runtime helpers in production chunks', async () => {
      const distDir = path.join(next.testDir, next.distDir)
      const staticBundleBasenames = (await listClientChunks(distDir)).filter(
        (p) => p.endsWith('.js')
      )
      expect(staticBundleBasenames.length).toBeGreaterThan(0)

      let runtimeChunk: string | undefined
      for (const basename of staticBundleBasenames) {
        const content = await fs.readFile(path.join(distDir, basename), 'utf8')
        if (content.includes('globalThis.TURBOPACK={push:')) {
          runtimeChunk = content
          break
        }
      }
      expect(runtimeChunk).toBeDefined()

      // Unused capability-gated browser runtime helpers
      expect(runtimeChunk).not.toContain('MODULE_NOT_FOUND')
      expect(runtimeChunk).not.toContain('importScripts')
      expect(runtimeChunk).not.toContain('HMR update')
      expect(runtimeChunk).not.toContain(
        'dynamic usage of require is not supported'
      )
      expect(runtimeChunk).not.toContain('stylesheet')
      expect(runtimeChunk).not.toContain('new Proxy')
      expect(runtimeChunk).not.toContain('x:/')
    })
  }
})
