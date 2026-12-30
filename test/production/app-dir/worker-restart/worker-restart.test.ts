import { FileRef, nextTestSetup } from 'e2e-utils'
import { join } from 'path'

describe('worker-restart', () => {
  describe('retries', () => {
    const { next } = nextTestSetup({
      files: __dirname + '/fixtures/retries',
      skipStart: true,
    })

    it('should support configurable static generation retries', async () => {
      const { cliOutput } = await next.build()
      expect(cliOutput).toContain('This page is bad!')
      expect(cliOutput).toContain(
        'Failed to build /page: / (attempt 2 of 3). Retrying again shortly.'
      )
      expect(cliOutput).toContain('Failed to build /page: / after 3 attempts.')
    })
  })

  describe('with experimental.staticGenerationAdaptive', () => {
    describe('retries', () => {
      const { next } = nextTestSetup({
        // The fixture's own next.config.js is replaced by `nextConfig`.
        files: { app: new FileRef(join(__dirname, 'fixtures/retries/app')) },
        skipStart: true,
        nextConfig: {
          experimental: {
            staticGenerationRetryCount: 3,
            staticGenerationAdaptive: true,
          },
        },
      })

      it('should support configurable static generation retries', async () => {
        const { cliOutput } = await next.build()
        expect(cliOutput).toContain('This page is bad!')
        expect(cliOutput).toContain(
          'Failed to build /page: / (attempt 2 of 3). Retrying again shortly.'
        )
        expect(cliOutput).toContain(
          'Failed to build /page: / after 3 attempts.'
        )
      })
    })
  })
})
