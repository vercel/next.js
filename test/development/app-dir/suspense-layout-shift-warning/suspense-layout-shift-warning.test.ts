import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('suspense-layout-shift-warning', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  const warnings = (output: string) =>
    output
      .split('\n')
      .filter((line) => line.includes('A Suspense boundary changed height'))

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
      'Inspect the Layout shifts track in Chrome Performance: https://developer.chrome.com/docs/devtools/performance/reference#layout-shifts'
    )
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).not.toContain(
      'agent-browser react suspense'
    )
  })

  it('reports a list of boundaries with the same fallback and heights once', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/list')
    await browser.waitForElementByCss('#stock-3')

    await retry(() => {
      expect(warnings(next.cliOutput.slice(outputIndex))).toHaveLength(1)
    })
    // Each button is named as moved by its own boundary alone, not by the
    // boundaries above it.
    expect(warnings(next.cliOutput.slice(outputIndex))[0]).toContain(
      'the fallback (<p.stock>) was 20px tall and the content is 40px. <button.add> after it moved 20px down. 2 more boundaries on the page did the same.'
    )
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
      expect(lines[0]).not.toContain('Layout shift score:')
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
