import { FileRef, nextTestSetup } from 'e2e-utils'
import { join } from 'path'

describe('worker-restart', () => {
  describe('with experimental.staticGenerationAdaptive', () => {
    describe('timeout', () => {
      const { next } = nextTestSetup({
        // The fixture's own next.config.js is replaced by `nextConfig`.
        files: { app: new FileRef(join(__dirname, 'fixtures/timeout/app')) },
        skipStart: true,
        nextConfig: {
          staticPageGenerationTimeout: 10,
          experimental: { staticGenerationAdaptive: true },
        },
      })

      it('should exhaust all restart attempts without worker errors', async () => {
        const { cliOutput } = await next.build()
        expect(cliOutput).toContain(
          'Failed to build /bad-page/page: /bad-page (attempt 1 of 3) because it took more than 10 seconds. Retrying again shortly.'
        )
        expect(cliOutput).toContain(
          'Failed to build /bad-page/page: /bad-page after 3 attempts'
        )
        expect(cliOutput).not.toContain(
          'Error: Worker is ended, no more calls can be done to it'
        )
      })
    })
  })
})
