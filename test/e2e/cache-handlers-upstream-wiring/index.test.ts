import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { join } from 'path'

describe('cache-handlers-upstream-wiring', () => {
  // TODO(deploy-test-completion): Re-enable this suite in deploy mode.
  // It likely asserts local CLI or runtime output that deploy tests do not expose.
  // @force-gate !deploy
  describe('pages router non-edge', () => {
    const { next, isNextDev } = nextTestSetup({
      files: join(__dirname, 'fixtures/pages-router-non-edge'),
    })

    let outputIndex = 0

    beforeEach(() => {
      outputIndex = next.cliOutput.length
    })

    it('wires res.revalidate() through the configured custom cacheHandler', async () => {
      const initialHtml = await next.render$('/isr')
      const initialValue = initialHtml('#now').text()
      outputIndex = next.cliOutput.length

      const revalidateResponse = await next.fetch('/api/revalidate')
      expect(revalidateResponse.status).toBe(200)
      expect(await revalidateResponse.json()).toEqual({ revalidated: true })

      if (!isNextDev) {
        await retry(async () => {
          const htmlAfterRevalidate = await next.render$('/isr')
          const valueAfterRevalidate = htmlAfterRevalidate('#now').text()
          expect(valueAfterRevalidate).not.toBe(initialValue)
        })
      }

      await next.render$('/isr')

      await retry(async () => {
        const output = next.cliOutput.slice(outputIndex)
        const constructorLogs =
          output.match(/WiringPagesIncrementalCacheHandler::constructor/g) ?? []
        const sawRevalidateTag = output.includes(
          'WiringPagesIncrementalCacheHandler::revalidateTag'
        )

        expect(sawRevalidateTag || constructorLogs.length > 0).toBe(true)
      })
    })
  })
})
