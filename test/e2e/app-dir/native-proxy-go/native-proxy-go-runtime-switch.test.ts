import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// Vercel provisions Go only when the adapter is enabled.
// @force-gate turbopack && (!vercel || adapter)
describe('native-proxy-go', () => {
  // @force-gate !deploy
  describe('local checks', () => {
    const { next, isNextStart } = nextTestSetup({ files: __dirname })

    // In development, the first request waits for a cold Go build of the
    // standard library and proxy.go. The flake job runs this suite three times
    // concurrently with an empty Go build cache, where that request has exceeded
    // the default 120s test timeout.
    const coldGoBuildTimeout = 180_000

    it(
      'maps nextjs.org/go to the SDK in the installed next package',
      async () => {
        // proxy.go imports nextjs.org/go. The fixture's go.mod has neither the
        // requirement nor the replacement: Next.js adds the replacement, and the
        // requirement because the SDK is imported, once the dev server or build
        // has set up the bundler, which happens no later than the first request.
        await next.fetch('/')
        const goMod = await next.readFile('go.mod')
        expect(goMod).toMatch(/^require nextjs\.org\/go v0\.0\.0$/m)
        expect(goMod).toMatch(/^replace nextjs\.org\/go => \.\/\S+\/next\/go$/m)
      },
      coldGoBuildTimeout
    )

    it('runs without a JavaScript middleware entry', async () => {
      await expect(
        next.readFile('.next/server/middleware.js')
      ).rejects.toThrow()
      await expect(
        next.readFile('.next/server/middleware.js.nft.json')
      ).rejects.toThrow()
      if (isNextStart) {
        const manifest = JSON.parse(
          await next.readFile('.next/server/functions-config-manifest.json')
        )
        expect(manifest.functions['/_middleware']).toMatchObject({
          runtime: 'go',
          nativeEntry: 'middleware.native.json',
        })
      }
      expect(
        (await next.fetch('/native-proxy/inspect')).headers.get('x-go-proxy')
      ).toBe('yes')
    })

    // Runtime changes and removal are development-only operations.
    // @force-gate dev
    it('switches between Go, Node.js, and Edge middleware and clears removed entries', async () => {
      const proxy = await next.readFile('proxy.go')
      const response = () => next.fetch('/native-proxy/inspect')
      try {
        await next.deleteFile('proxy.go')
        await retry(async () => {
          const res = await response()
          expect(res.status).toBe(200)
          expect(res.headers.get('x-go-proxy')).toBeNull()
        }, 15000)
        await next.patchFile(
          'proxy.ts',
          `import { NextResponse } from 'next/server'
         export function proxy() {
           const response = NextResponse.next()
           response.headers.set('x-js-proxy', 'yes')
           return response
         }`
        )
        await retry(async () => {
          const res = await response()
          expect(res.status).toBe(200)
          expect(res.headers.get('x-js-proxy')).toBe('yes')
          expect(res.headers.get('x-go-proxy')).toBeNull()
        }, 15000)
        await next.deleteFile('proxy.ts')
        await next.patchFile(
          'middleware.ts',
          `import { NextResponse } from 'next/server'
         export function middleware() {
           const response = NextResponse.next()
           response.headers.set('x-edge-proxy', 'yes')
           return response
         }`
        )
        await retry(async () => {
          const res = await response()
          expect(res.status).toBe(200)
          expect(res.headers.get('x-edge-proxy')).toBe('yes')
          expect(res.headers.get('x-js-proxy')).toBeNull()
          expect(res.headers.get('x-go-proxy')).toBeNull()
        }, 15000)
        await next.deleteFile('middleware.ts')
        await next.patchFile('proxy.go', proxy)
        await retry(async () => {
          const res = await response()
          expect(res.status).toBe(200)
          expect(res.headers.get('x-go-proxy')).toBe('yes')
          expect(res.headers.get('x-js-proxy')).toBeNull()
          expect(res.headers.get('x-edge-proxy')).toBeNull()
        }, 15000)
        await next.patchFile('proxy.go', proxy.replace('"yes"', '"edited"'))
        await retry(async () => {
          expect((await response()).headers.get('x-go-proxy')).toBe('edited')
        }, 15000)
      } finally {
        await next.deleteFile('proxy.ts')
        await next.deleteFile('middleware.ts')
        await next.patchFile('proxy.go', proxy)
        await retry(async () => {
          expect((await response()).headers.get('x-go-proxy')).toBe('yes')
        }, 15000)
      }
    })
  })
})
