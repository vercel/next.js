import { nextTestSetup } from 'e2e-utils'

describe('use cache timeout in the dynamic cache stage', () => {
  const { next } = nextTestSetup({ files: __dirname })

  it('allows a slow cache fill after resuming from a short-stale cache', async () => {
    // Warm only the first cache so the page resumes in Dynamic_cache before
    // reading the second, cold cache.
    const warm = await next.fetch('/dynamic-cache/warm')
    expect(warm.status).toBe(200)
    expect(await warm.text()).toBe('short stale')

    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/dynamic-cache')
    await expect(browser.elementByCss('#cached').text()).resolves.toBe(
      'short stale: slow value'
    )

    expect(next.cliOutput.slice(outputIndex)).not.toContain(
      'took too long during prerendering'
    )
  })
})
