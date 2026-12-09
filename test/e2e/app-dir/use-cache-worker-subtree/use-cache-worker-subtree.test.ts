import { nextTestSetup } from 'e2e-utils'

// A `"use cache"` function whose module subtree spawns a worker thread. With
// durable `"use cache"` entries (Turbopack production builds), the cached
// function's subtree is hashed with a dedicated chunking context. Worker
// references in that subtree must not make the build fail.
//
// Webpack doesn't bundle `new Worker(new URL(...))` worker threads in server
// code, so the fixture can't run there.
// @force-gate turbopack
describe('use-cache-worker-subtree', () => {
  const { next, isNextStart, skipped } = nextTestSetup({
    files: __dirname,
    env: { TURBOPACK_PRINT_USE_CACHE_SUBTREE: '1' },
  })

  if (skipped) {
    return
  }

  it('renders the result of a worker spawned in a cached function', async () => {
    const $ = await next.render$('/')
    expect($('#result').text()).toBe('from-worker')
  })

  if (isNextStart) {
    it('hashes the subtree containing the worker reference', () => {
      // Printed for each cached function when TURBOPACK_PRINT_USE_CACHE_SUBTREE
      // is set, including the module that creates the worker.
      const output = next.cliOutput.replaceAll('\\', '/')
      const sections = output.split('Modules in subtree for ')
      const subtree = sections.find((section) =>
        section.split('\n', 1)[0].includes('app/cached.ts')
      )
      expect(subtree).toBeDefined()
      expect(subtree).toContain("'[project]/app/run-worker.ts'")
    })
  }
})
