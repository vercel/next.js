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
      'Learn more: https://nextjs.org/docs/app/guides/streaming#choosing-a-fallback'
    )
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
