import { retry } from 'next-test-utils'
import { setupNativeGoConfigDev } from '../native-go-config.util'

// Vercel provisions Go only when the adapter is enabled.
// @force-gate turbopack && (!vercel || adapter)
// @force-gate dev
describe('static Go config', () => {
  const next = setupNativeGoConfigDev()

  it('updates the proxy matcher after a literal edit', async () => {
    const source = await next.readFile('proxy.go')
    try {
      await next.patchFile(
        'proxy.go',
        source.replace('Source: "/configured"', 'Source: "/"')
      )
      await retry(async () => {
        expect((await next.fetch('/')).headers.get('x-static-go-config')).toBe(
          'matched'
        )
        expect(
          (await next.fetch('/configured')).headers.get('x-static-go-config')
        ).toBeNull()
      }, 60_000)
    } finally {
      await next.patchFile('proxy.go', source)
    }
    await retry(async () => {
      expect(
        (await next.fetch('/configured')).headers.get('x-static-go-config')
      ).toBe('matched')
      expect(
        (await next.fetch('/')).headers.get('x-static-go-config')
      ).toBeNull()
    }, 60_000)
  }, 180_000)

  it('fails requests instead of skipping the proxy while its Config is invalid', async () => {
    // Go accepts the literal; Next.js matcher validation rejects it, which
    // `next build` reports as an error. Dev must not serve the routes the
    // proxy guards without running it.
    const source = await next.readFile('proxy.go')
    try {
      await next.patchFile(
        'proxy.go',
        source.replace('Source: "/configured"', 'Source: "invalid"')
      )
      await retry(async () => {
        const response = await next.fetch('/configured')
        expect(response.status).toBe(500)
        expect(await response.text()).not.toBe('configured route')
      }, 60_000)
      expect(next.cliOutput).toContain('must start with /')
    } finally {
      await next.patchFile('proxy.go', source)
    }
    await retry(async () => {
      const response = await next.fetch('/configured')
      expect(await response.text()).toBe('configured route')
      expect(response.headers.get('x-static-go-config')).toBe('matched')
    }, 60_000)
  }, 240_000)
})
