import { nextTestSetup } from 'e2e-utils'
import { assertCssHmrStartupRecovery } from '../../lib/css-hmr-initial-load-race'
import { retry } from 'next-test-utils'

// This case edits the configuration and observes development HMR.
// @force-gate dev && turbopack
describe('css-hmr-pages-initial-load-race', () => {
  const { next } = nextTestSetup({ files: __dirname })

  beforeAll(async () => {
    // The dev server logs that it is ready before it watches the config file.
    // Complete a render on the original server before editing the config.
    await next.render('/')
  })

  it('establishes a fresh global baseline after configuration replacement', async () => {
    const originalConfig = await next.readFile('next.config.ts')
    try {
      await next.patchFile(
        'next.config.ts',
        `export default {
          async headers() {
            return [{ source: '/:path*', headers: [{ key: 'x-observer-config', value: 'replaced' }] }]
          }
        }`
      )
      await retry(async () => {
        const response = await next.fetch('/')
        expect(response.status).toBe(200)
        expect(response.headers.get('x-observer-config')).toBe('replaced')
      }, 30_000)
      await assertCssHmrStartupRecovery(next, '/', 'global.css')
    } finally {
      await next.patchFile('next.config.ts', originalConfig)
    }
  })
})
