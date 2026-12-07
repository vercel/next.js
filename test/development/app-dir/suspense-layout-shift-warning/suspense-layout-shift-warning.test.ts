import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('suspense-layout-shift-warning', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  const warnings = (output: string) =>
    output
      .split('\n')
      .filter((line) => /Suspense boundar(?:y|ies) changed height/.test(line))

  it('warns when the content is a different height than the fallback and moves what follows', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/shift')
    await browser.waitForElementByCss('#rows')

    await retry(() => {
      expect(warnings(next.cliOutput.slice(outputIndex))).toHaveLength(1)
    })
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).toContain(
      'the fallback (<ul.fallback>) was 600px tall and the content is 200px. <footer#footer> after it moved 400px up.'
    )
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).toContain(
      'Debug this layout shift: https://nextjs.org/docs/app/guides/streaming#debug-layout-shifts'
    )
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).not.toContain(
      'agent-browser react suspense'
    )
  })

  it('only scores browser records that match the measured reveal', async () => {
    const outputIndex = next.cliOutput.length
    await next.browser('/shift', {
      async beforePageLoad(page) {
        await page.addInitScript(() => {
          window.PerformanceObserver = class extends PerformanceObserver {
            constructor(callback: PerformanceObserverCallback) {
              super(callback)
              const observe = this.observe.bind(this)
              this.observe = (options) => {
                if (options.type !== 'layout-shift') {
                  observe(options)
                  return
                }
                const observer = new MutationObserver(() => {
                  const rows = document.querySelector('#rows')
                  const footer = document.querySelector('#footer')
                  if (!rows?.getClientRects().length || !footer) return
                  observer.disconnect()
                  setTimeout(() => {
                    const now = performance.now()
                    const shift = (
                      node: Element,
                      value: number,
                      startTime: number,
                      top: number
                    ) => ({
                      name: '',
                      entryType: 'layout-shift',
                      duration: 0,
                      startTime,
                      value,
                      hadRecentInput: false,
                      sources: [
                        {
                          node,
                          previousRect: new DOMRect(0, 600, 100, 20),
                          currentRect: new DOMRect(0, top, 100, 20),
                        },
                      ],
                      toJSON: () => ({}),
                    })
                    const entries = [
                      shift(footer, 0.25, now - 1000, 200),
                      shift(rows, 0.25, now, 200),
                      shift(footer, 0.25, now, 300),
                      shift(footer, 0.125, now, 200),
                    ]
                    callback(
                      {
                        getEntries: () => entries,
                        getEntriesByType: (type) =>
                          entries.filter((entry) => entry.entryType === type),
                        getEntriesByName: (name) =>
                          entries.filter((entry) => entry.name === name),
                      },
                      this
                    )
                  }, 0)
                })
                observer.observe(document, { childList: true, subtree: true })
              }
            }
          }
        })
      },
    })

    await retry(() => {
      const lines = warnings(next.cliOutput.slice(outputIndex))
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain(
        '<footer#footer> after it moved 400px up. Browser layout shift score near the reveal: 0.125.'
      )
    })
  })

  it('reports a list of boundaries with the same fallback and heights once', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/list')
    await browser.waitForElementByCss('#stock-3')

    await retry(() => {
      expect(warnings(next.cliOutput.slice(outputIndex))).toHaveLength(1)
    })
    const [warning] = warnings(next.cliOutput.slice(outputIndex))
    expect(warning).toContain(
      '3 Suspense boundaries changed height when their content arrived: each fallback (<p.stock>) was 20px tall and the content is 40px. Nearby content moved during these reveals.'
    )
    expect(warning).not.toContain('px down')
    expect(warning).not.toContain('layout shift score')
    expect(warning).toContain('agent-browser react suspense --json')
  })

  it('does not count the follower margin when the fallback took no space', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/empty')
    await browser.waitForElementByCss('#rows')

    await retry(() => {
      expect(warnings(next.cliOutput.slice(outputIndex))).toHaveLength(1)
    })
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).toContain(
      'its fallback took no space and the content is 200px tall. <footer#footer> after it moved 200px down.'
    )
  })

  it('warns when a fallback collapses because the content renders nothing', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/content-empty')
    await browser.waitForElementByCss('#footer')

    await retry(() => {
      expect(warnings(next.cliOutput.slice(outputIndex))).toHaveLength(1)
    })
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).toContain(
      'the fallback (<ul.fallback>) was 300px tall and the content took no space. <footer#footer> after it moved 300px up.'
    )
  })

  it('names the moved content rather than a preceding fixed or sticky element', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/positioned')
    await browser.waitForElementByCss('#rows')

    await retry(() => {
      expect(warnings(next.cliOutput.slice(outputIndex))).toHaveLength(1)
    })
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).toContain(
      '<footer#footer> after it moved 400px up.'
    )
  })

  it('reports a height change without blaming the boundary for opposite page movement', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/mixed-movement')
    await browser.waitForElementByCss('#rows')

    await retry(() => {
      const lines = warnings(next.cliOutput.slice(outputIndex))
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain(
        'the fallback (<ul.fallback>) was 100px tall and the content is 200px.'
      )
      expect(lines[0]).toContain(
        'Nearby content moved during the reveal, but its movement could not be attributed to this boundary alone.'
      )
      expect(lines[0]).not.toContain('<footer#footer>')
      expect(lines[0]).not.toContain('Browser layout shift score')
      expect(lines[0]).toContain('agent-browser react suspense --json')
    })
  })

  it('does not warn when the fallback has the height of the content', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/steady')
    await browser.waitForElementByCss('#rows')
    // Give a warning the time it would need to reach the terminal.
    await new Promise((resolve) => setTimeout(resolve, 1000))

    expect(warnings(next.cliOutput.slice(outputIndex))).toEqual([])
  })
})
