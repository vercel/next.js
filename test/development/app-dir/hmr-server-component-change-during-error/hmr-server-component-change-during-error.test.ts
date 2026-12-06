import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// The fix and the log the test waits for are in the Turbopack dev server.
// @force-gate turbopack
describe('hmr-server-component-change-during-error', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: { NEXT_TEST_LOG_HMR: '1' },
  })

  it('applies a server component change made while another route had an error', async () => {
    // The number of errors in each update result the page was sent.
    const builds: number[] = []
    const browser = await next.browser('/', {
      beforePageLoad(page) {
        page.on('websocket', (ws) => {
          ws.on('framereceived', ({ payload }) => {
            if (typeof payload !== 'string' || !payload.startsWith('{')) return
            const message = JSON.parse(payload)
            if (message.type === 'built') builds.push(message.errors.length)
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

    // The change is flushed while the route's error blocks announcing it.
    const outputBefore = next.cliOutput.length
    await next.patchFile('app/value.ts', `export const value = 'two'\n`)
    await retry(async () => {
      expect(next.cliOutput.slice(outputBefore)).toContain(
        '[hmr-test] server-component-changes-blocked'
      )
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
      expect(builds.slice(buildsBefore)).toContain(0)
    })

    await retry(async () => {
      expect(await browser.elementByCss('#value').text()).toBe('two')
    })
  })
})
