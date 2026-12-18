import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// The fix and the built HMR hash synchronization are in the Turbopack dev server.
// @force-gate turbopack
describe('hmr-server-component-change-during-error', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('applies a server component change made while another route had an error', async () => {
    // Each update result the page was sent: refresh hash and error count.
    const builds: Array<{ hash: number; errors: number }> = []
    const browser = await next.browser('/', {
      beforePageLoad(page) {
        page.on('websocket', (ws) => {
          ws.on('framereceived', ({ payload }) => {
            if (typeof payload !== 'string' || !payload.startsWith('{')) return
            const message = JSON.parse(payload)
            if (message.type === 'built') {
              builds.push({
                hash: Number(message.hash),
                errors: message.errors.length,
              })
            }
          })
        })
      },
    })
    expect(await browser.elementByCss('#value').text()).toBe('one')

    const route = await next.readFile('app/api/route-with-error/route.ts')
    await next.patchFile(
      'app/api/route-with-error/route.ts',
      `import './missing'\n${route}`
    )
    expect((await next.fetch('/api/route-with-error')).status).toBe(500)
    await retry(async () => {
      expect(builds.at(-1)?.errors).toBeGreaterThan(0)
    })
    const hashBefore = builds.at(-1)!.hash

    // Wait for the change to be observed and flushed while the route's error
    // blocks announcing it. `built.hash` advances in the same turn as
    // `handleServerComponentChanges`, and `built` is sent at the update's
    // `end`, right after pending changes are checked.
    await next.patchFile('app/value.ts', `export const value = 'two'\n`)
    await retry(async () => {
      if (!builds.some((b) => b.errors > 0 && b.hash > hashBefore)) {
        // If `serverChanged` arrived after the edit's `end`, trigger another
        // `end` so pending changes are checked again and `built` is emitted.
        await next.fetch('/api/route-with-error')
      }
      expect(builds.some((b) => b.errors > 0 && b.hash > hashBefore)).toBe(true)
    })

    await next.patchFile('app/api/route-with-error/route.ts', route)
    expect((await next.fetch('/api/route-with-error')).status).toBe(200)
    // The change is announced by the next update that ends without errors.
    const buildsBefore = builds.length
    await next.patchFile(
      'app/api/route-with-error/route.ts',
      `${route}\n// edited\n`
    )
    await retry(async () => {
      expect(builds.slice(buildsBefore).map((b) => b.errors)).toContain(0)
    })

    await retry(async () => {
      expect(await browser.elementByCss('#value').text()).toBe('two')
    })
  })
})
