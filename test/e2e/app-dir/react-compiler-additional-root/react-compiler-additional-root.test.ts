import execa from 'execa'
import fs from 'fs-extra'
import { nextTestSetup } from 'e2e-utils'

// Additional roots are a Turbopack feature, and the external root this fixture
// links to only exists on the machine running the test.
// @force-gate turbopack && !deploy
describe('react compiler on an additional root', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  let externalRoot: string | undefined

  beforeAll(async () => {
    const result = await execa('node', ['prepare-additional-root.mjs'], {
      cwd: next.testDir,
    })
    externalRoot = result.stdout

    await next.start()
  })

  afterAll(async () => {
    try {
      await next.stop()
    } finally {
      if (externalRoot) {
        await fs.remove(externalRoot)
      }
    }
  })

  // Regression test for a build failure ("failed to resolve relative path for
  // react compiler plugin") when the Babel plugin resolves to a filesystem
  // other than the project's, which is what happens when `next` is installed in
  // pnpm's global virtual store.
  it('compiles with the plugin resolved outside the project root', async () => {
    // `next.browser` waits for hydration, so the page's module — and the
    // marker the plugin prepends to it — has already run.
    const browser = await next.browser('/')
    expect(await browser.elementByCss('#page').text()).toBe('hello world')
    expect(await browser.eval('globalThis.__stubReactCompilerRan')).toBe(true)
  })
})
