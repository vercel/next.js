import { nextTestSetup } from 'e2e-utils'
import { load } from 'cheerio'
import { retry } from 'next-test-utils'
import { join } from 'path'

export function runCacheControlRestartTest(
  fixture: 'default' | 'custom' | 'cache-components' | 'pages'
) {
  // An on-demand entry must retain its lifetime when read by a new process.
  describe('isr-cache-control-restart', () => {
    describe(`${fixture} cache`, () => {
      const { next } = nextTestSetup({
        files: join(__dirname, fixture),
      })

      it('keeps the Cache-Control and freshness of an on-demand page after a restart', async () => {
        const rendered = await next.fetch('/1')
        expect(rendered.status).toBe(200)
        expect(rendered.headers.get('x-nextjs-cache')).toBe('MISS')
        const cacheControl = rendered.headers.get('cache-control')
        expect(cacheControl).toContain('s-maxage=3600')
        expect(load(await rendered.text())('#page').text()).toBe('page 1')

        const renderedAt = performance.now()
        await next.stop()

        // The broken fallback lifetime is one second. Age the entry beyond it,
        // but keep it well within the intended one-hour lifetime.
        await retry(() => {
          expect(performance.now() - renderedAt).toBeGreaterThan(2000)
        }, 5000)

        await next.start({ skipBuild: true })

        const cached = await next.fetch('/1')
        expect(cached.status).toBe(200)
        expect(cached.headers.get('x-nextjs-cache')).toBe('HIT')
        expect(cached.headers.get('cache-control')).toBe(cacheControl)
        expect(load(await cached.text())('#page').text()).toBe('page 1')

        const repeated = await next.fetch('/1')
        expect(repeated.headers.get('x-nextjs-cache')).toBe('HIT')
        expect(repeated.headers.get('cache-control')).toBe(cacheControl)
      })
    })
  })
}
