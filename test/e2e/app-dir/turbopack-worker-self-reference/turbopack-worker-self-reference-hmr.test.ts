import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// HMR only exists in dev. These cover Turbopack's HMR chunk lists, and
// webpack doesn't bundle `new Worker(new URL(...))` worker threads in server
// code.
// @force-gate dev && turbopack
describe('self-referencing workers in dev', () => {
  const { next, skipped } = nextTestSetup({
    files: __dirname,
  })

  if (skipped) {
    return
  }

  // The page stays subscribed to HMR while a self-spawning worker lazily
  // compiles a worker-only module. The page's chunk list must leave the nested
  // worker's chunk list out, so page updates keep applying as HMR updates.
  it('applies page HMR updates and picks up worker edits with a self-spawning worker', async () => {
    const browser = await next.browser('/hmr')
    await retry(async () => {
      expect(await browser.elementByCss('#hmr-marker').text()).not.toBe('')
    })
    const marker = await browser.elementByCss('#hmr-marker').text()

    await browser.elementByCss('#hmr-spawn').click()
    await retry(async () => {
      expect(await browser.elementByCss('#hmr-response').text()).toBe(
        'nested:worker-before:ping|parent'
      )
    })

    await next.patchFile('app/hmr/hmr-text.ts', (content) =>
      content.replace('page-before', 'page-after')
    )
    await retry(async () => {
      expect(await browser.elementByCss('#hmr-text').text()).toBe('page-after')
    })
    // An HMR update, not a full reload.
    expect(await browser.elementByCss('#hmr-marker').text()).toBe(marker)

    await next.patchFile('modules/hmr-worker-only.ts', (content) =>
      content.replace('worker-before', 'worker-after')
    )
    await retry(
      async () => {
        // Spawn a new worker and wait for its answer before checking it, so
        // a slow lazy compile isn't interrupted by the next attempt.
        await browser.elementByCss('#hmr-spawn').click()
        await retry(async () => {
          expect(await browser.elementByCss('#hmr-response').text()).not.toBe(
            'waiting'
          )
        }, 10_000)
        expect(await browser.elementByCss('#hmr-response').text()).toBe(
          'nested:worker-after:ping|parent'
        )
      },
      30_000,
      1_000
    )
    expect(await browser.elementByCss('#hmr-marker').text()).toBe(marker)

    expect(next.cliOutput).not.toContain('merged instruction')
    expect(next.cliOutput).not.toContain('panicked')
  })

  // Worker thread entries are left out of the server entry's HMR chunk list.
  // Editing a module only the worker thread uses must still reach the next
  // request.
  it('picks up edits to a module only a self-spawning worker thread uses', async () => {
    expect(await next.render('/api/node-worker')).toBe(
      'nested:node-before:2|parent:1'
    )

    await next.patchFile('modules/node-worker-only.ts', (content) =>
      content.replace('node-before', 'node-after')
    )
    await retry(async () => {
      expect(await next.render('/api/node-worker')).toBe(
        'nested:node-after:2|parent:1'
      )
    })
  })
})
