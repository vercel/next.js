import { nextTestSetup } from 'e2e-utils'
import { check } from 'next-test-utils'

describe('compilation errors per page', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('only fails the page whose module graph is broken', async () => {
    const healthyResponse = await next.fetch('/ok')
    expect(healthyResponse.status).toBe(200)

    const brokenResponse = await next.fetch('/broken')
    expect(brokenResponse.status).toBe(500)

    // The error of the page is still reported, it is only not reported for the
    // other pages.
    await check(() => {
      expect(next.cliOutput).toContain("Can't resolve './does-not-exist'")
      return 'yes'
    }, 'yes')

    // The error belongs to /broken, so a page that compiled without errors has
    // to keep working for as long as that error stands.
    const healthyResponseAfterError = await next.fetch('/ok')
    expect(healthyResponseAfterError.status).toBe(200)

    const brokenResponseAgain = await next.fetch('/broken')
    expect(brokenResponseAgain.status).toBe(500)
  })
})
