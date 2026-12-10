import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// The fix is in the Turbopack HMR client runtime.
// @force-gate turbopack
describe('hmr-held-stylesheet-readded', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('applies a stylesheet that was removed and added again while updates were held', async () => {
    // The number of errors in each update result the page was sent.
    const builds: number[] = []
    const heldCssBatches: string[][] = []
    const browser = await next.browser('/', {
      beforePageLoad(page) {
        page.on('websocket', (ws) => {
          ws.on('framereceived', ({ payload }) => {
            if (typeof payload !== 'string' || !payload.startsWith('{')) return
            const message = JSON.parse(payload)
            if (message.type === 'built') builds.push(message.errors.length)
            if (
              message.type === 'turbopack-message' &&
              Array.isArray(message.data)
            ) {
              const cssUpdates = message.data.flatMap(
                (update: {
                  type?: string
                  instruction?: {
                    chunks?: Record<string, { type: string }>
                  }
                }) =>
                  update.type === 'partial'
                    ? Object.entries(update.instruction?.chunks ?? {})
                        .filter(([path]) => path.endsWith('.css'))
                        .map(([, change]) => change.type)
                    : []
              )
              if (cssUpdates.length > 0) heldCssBatches.push(cssUpdates)
            }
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

    // While errors block RSC notifications, `Compiled in` is only logged after
    // `sendTurbopackMessage` queues a client HMR update. Wait for the delete
    // and re-add updates to be queued separately before fixing the error.
    let outputBefore = next.cliOutput.length
    await next.patchFile('app/page.tsx', broken(withoutStyles))
    await retry(async () => {
      expect(next.cliOutput.slice(outputBefore)).toContain('Compiled in ')
    })
    outputBefore = next.cliOutput.length
    await next.patchFile('app/styles.css', '.text {\n  color: blue;\n}\n')
    await next.patchFile('app/page.tsx', broken(page))
    await retry(async () => {
      expect(next.cliOutput.slice(outputBefore)).toContain('Compiled in ')
    })

    await next.patchFile('app/page.tsx', page)
    await retry(async () => {
      expect(
        heldCssBatches.some((batch) => {
          const deleted = batch.indexOf('deleted')
          return deleted !== -1 && batch.indexOf('added', deleted + 1) !== -1
        })
      ).toBe(true)
    })
    await retry(async () => {
      expect(await color()).toBe('rgb(0, 0, 255)')
    })
  })
})
