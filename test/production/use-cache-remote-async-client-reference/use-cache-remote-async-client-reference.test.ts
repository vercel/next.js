import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// A 'use cache: remote' entry is written by one server process and read by a
// fresh process using the same build output, as happens with a remote cache
// shared between instances. The cached function references a client component
// only through a dynamic import (`import()` or `next/dynamic`), so on a cache
// hit nothing has loaded the chunk of its client reference proxy before the
// cached payload is decoded.
//
// This lives in test/production because it needs to restart `next start`
// against a cache handler that persists to disk.
describe('use-cache-remote-async-client-reference', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it.each([
    { pathname: '/', selector: '#client', prefix: 'cached at' },
    {
      pathname: '/next-dynamic',
      selector: '#dynamic-client',
      prefix: 'dynamic cached at',
    },
  ])(
    'decodes a remote cache entry written by another process at $pathname',
    async ({ pathname, selector, prefix }) => {
      // Instance 1: cache miss, fills the entry.
      const outputIndex = next.cliOutput.length
      const first = await next.render$(pathname)
      const cachedText = first(selector).text()
      expect(cachedText).toMatch(new RegExp(`^${prefix} \\d+$`))
      await retry(() => {
        expect(next.cliOutput.slice(outputIndex)).toContain(
          'FileCacheHandler::set'
        )
      })

      // Instance 2: same build output, new process, cache hit.
      await next.stop()
      await next.start({ skipBuild: true })
      const second = await next.render$(pathname)
      expect(second(selector).text()).toBe(cachedText)

      // `next.start()` resets `next.cliOutput`, so this only covers instance 2.
      await retry(() => {
        expect(next.cliOutput).toContain('FileCacheHandler::get hit')
      })
      expect(next.cliOutput).not.toContain('module factory is not available')
    }
  )
})
