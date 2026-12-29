import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { join } from 'path'

describe('cache-handlers-upstream-wiring', () => {
  // TODO(deploy-test-completion): Re-enable this suite in deploy mode.
  // It likely asserts local CLI or runtime output that deploy tests do not expose.
  // @force-gate !deploy
  describe('cacheComponents enabled, non-edge app router', () => {
    const { next, isNextDev } = nextTestSetup({
      files: join(__dirname, 'fixtures/non-edge-cache-components'),
    })

    let outputIndex = 0

    beforeEach(() => {
      outputIndex = next.cliOutput.length
    })

    it('uses configured cacheHandlers for custom app-router cache kind', async () => {
      const pageResponse = await next.fetch('/')
      expect(pageResponse.status).toBe(200)

      await retry(async () => {
        const output = isNextDev
          ? next.cliOutput.slice(outputIndex)
          : next.cliOutput
        expect(output).toContain('WiringModernCacheHandler::set')
        expect(output).toContain('WiringModernCacheHandler::get')
      })
    })

    it('wires revalidateTag and revalidatePath to the custom cache handler', async () => {
      const seedResponse = await next.fetch('/revalidate-target')
      expect(seedResponse.status).toBe(200)

      const browser = await next.browser('/revalidate-actions')
      await browser.elementById('revalidate-tag').click()
      await browser.elementById('revalidate-path').click()

      await retry(async () => {
        const output = next.cliOutput.slice(outputIndex)
        const updateTagLogs =
          output.match(/WiringModernCacheHandler::updateTags/g) ?? []

        expect(updateTagLogs.length).toBeGreaterThanOrEqual(2)
        expect(output).toContain('custom-tag')
      })
    })
  })
})
