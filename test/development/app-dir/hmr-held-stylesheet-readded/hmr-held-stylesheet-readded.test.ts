import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// The fix is in the Turbopack HMR client runtime, and the test waits for a
// log from the Turbopack dev server.
// @force-gate turbopack
describe('hmr-held-stylesheet-readded', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: { NEXT_TEST_LOG_HMR: '1' },
  })

  it('applies a stylesheet that was removed and added again while updates were held', async () => {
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
    const color = () =>
      browser.eval<string>(
        `getComputedStyle(document.getElementById('text')).color`
      )
    await retry(async () => {
      expect(await color()).toBe('rgb(255, 0, 0)')
    })

    const page = await next.readFile('app/page.tsx')
    const broken = (source: string) => `import './missing'\n${source}`
    const withoutStyles = page.replace("import './styles.css'\n", '')

    // Errors hold the page's updates until they are fixed.
    const buildsBefore = builds.length
    await next.patchFile('app/page.tsx', broken(page))
    await retry(async () => {
      expect(builds.slice(buildsBefore).some((errors) => errors > 0)).toBe(true)
    })

    // The stylesheet's chunk is deleted, changed and added again, as separate
    // held updates.
    let outputBefore = next.cliOutput.length
    await next.patchFile('app/page.tsx', broken(withoutStyles))
    await retry(async () => {
      expect(next.cliOutput.slice(outputBefore)).toMatch(
        /\[hmr-test\] turbopack-update .*\.css":\{"type":"deleted"\}/
      )
    })
    outputBefore = next.cliOutput.length
    await next.patchFile('app/styles.css', '.text {\n  color: blue;\n}\n')
    await next.patchFile('app/page.tsx', broken(page))
    await retry(async () => {
      expect(next.cliOutput.slice(outputBefore)).toMatch(
        /\[hmr-test\] turbopack-update .*\.css":\{"type":"added"\}/
      )
    })

    await next.patchFile('app/page.tsx', page)
    await retry(async () => {
      expect(await color()).toBe('rgb(0, 0, 255)')
    })
  })
})
