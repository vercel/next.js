import { nextTestSetup, type Playwright } from 'e2e-utils'
import { retry } from 'next-test-utils'

const isCacheComponentsEnabled = process.env.__NEXT_CACHE_COMPONENTS === 'true'

describe('server-components-hmr-cache', () => {
  const { next } = nextTestSetup({ files: __dirname, patchFileDelay: 1000 })
  let cliOutputLength: number

  const getLoggedAfterValue = async (browser: Playwright) => {
    // A previous test's after() can finish after this page has started loading.
    // Match the render shown in the browser, not the first log in the window.
    const renderValue = await browser.elementById('value').text()
    const match = next.cliOutput
      .slice(cliOutputLength)
      .split('\n')
      .find((line) => line.includes(`(render: ${renderValue})`))
      ?.match(/After: (\d\.\d+)/)

    if (!match) {
      throw new Error(`No logs from after() for render ${renderValue}`)
    }
    return match[1]
  }

  // Edge runtime is not supported with Cache Components.
  const runtimes = isCacheComponentsEnabled ? ['node'] : ['edge', 'node']

  beforeEach(() => {
    cliOutputLength = next.cliOutput.length
  })

  describe.each(runtimes)('%s runtime', (runtime) => {
    it('should use cached fetch calls for fast refresh requests', async () => {
      const browser = await next.browser(`/${runtime}`)
      const valueBeforePatch = await browser.elementById('value').text()

      await next.patchFile(
        'components/shared-page.tsx',
        (content) => content.replace('foo', 'bar'),
        async () => {
          await retry(async () => {
            const updatedContent = await browser.elementById('content').text()
            expect(updatedContent).toBe('bar')
            // TODO: remove custom duration in case we increase the default.
          }, 5000)

          const valueAfterPatch = await browser.elementById('value').text()
          expect(valueBeforePatch).toEqual(valueAfterPatch)
        }
      )
    })

    it('should not use cached fetch calls for intentional refresh requests', async () => {
      const browser = await next.browser(`/${runtime}`)
      const valueBeforeRefresh = await browser.elementById('value').text()
      await browser.elementByCss(`button`).click().waitForIdleNetwork()

      await retry(async () => {
        const valueAfterRefresh = await browser.elementById('value').text()
        expect(valueBeforeRefresh).not.toEqual(valueAfterRefresh)
        // TODO: remove custom duration in case we increase the default.
      }, 5000)
    })

    describe('in after()', () => {
      it('should use cached fetch calls for fast refresh requests', async () => {
        const browser = await next.browser(`/${runtime}`)
        const valueBeforePatch = await retry(() => getLoggedAfterValue(browser))
        cliOutputLength = next.cliOutput.length

        await next.patchFile(
          'components/shared-page.tsx',
          (content) => content.replace('foo', 'bar'),
          async () => {
            await retry(async () => {
              const updatedContent = await browser.elementById('content').text()
              expect(updatedContent).toBe('bar')
              // TODO: remove custom duration in case we increase the default.
            }, 5000)

            const valueAfterPatch = await retry(() =>
              getLoggedAfterValue(browser)
            )
            expect(valueBeforePatch).toEqual(valueAfterPatch)
          }
        )
      })

      it('should not use cached fetch calls for intentional refresh requests', async () => {
        const browser = await next.browser(`/${runtime}`)
        const valueBeforeRefresh = await retry(() =>
          getLoggedAfterValue(browser)
        )
        cliOutputLength = next.cliOutput.length

        await browser.elementByCss(`button`).click().waitForIdleNetwork()

        await retry(async () => {
          const valueAfterRefresh = await getLoggedAfterValue(browser)
          expect(valueBeforeRefresh).not.toEqual(valueAfterRefresh)
          // TODO: remove custom duration in case we increase the default.
        }, 5000)
      })
    })
  })

  it('should support reading from an infinite streaming fetch', async () => {
    const browser = await next.browser('/infinite-stream')
    const text = await browser.elementByCss('p').text()
    expect(text).toBe('data: chunk-1')

    // The fetch is aborted after reading the first chunk, which is intentional,
    // so we shouldn't warn about failing to cache it.
    expect(next.cliOutput.slice(cliOutputLength)).not.toContain(
      'Failed to set fetch cache'
    )
  })
})
