import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import type { NextInstance } from 'e2e-utils'
import { getClientReferenceManifest, retry } from 'next-test-utils'

/**
 * Returns the client references of the page whose RSC proxy module is defined in
 * the RSC chunks that the client reference manifest lists.
 */
function getClientReferencesInRscChunks(
  next: NextInstance,
  page: string
): string[] {
  const { clientModules, rscModuleMapping } = getClientReferenceManifest(
    next,
    page
  )
  const proxies = Object.entries(clientModules).flatMap(([key, { id }]) => {
    const proxy = rscModuleMapping[id]?.['*']
    return proxy ? [{ key, ...proxy }] : []
  })
  const chunks = new Set(proxies.flatMap((proxy) => proxy.chunks))
  // A Turbopack server chunk exports a flat list of module ids and factories.
  const definedIds = new Set(
    [...chunks].flatMap((chunk): unknown[] =>
      require(path.join(next.testDir, next.distDir, chunk))
    )
  )
  return proxies
    .filter((proxy) => definedIds.has(proxy.id))
    .map((proxy) => proxy.key)
}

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

  // The proxies of the framework's client components are already loaded by the
  // RSC entry. Including them would also build the RSC chunks of each page from
  // the framework proxies of every page, which is slow in apps with many pages.
  // Webpack doesn't emit RSC chunks for client reference proxies.
  // @force-gate turbopack
  it('only emits RSC chunks for proxies that the entry does not load', () => {
    expect(getClientReferencesInRscChunks(next, '/page')).toEqual([
      expect.stringContaining('app/client.tsx'),
    ])
    expect(getClientReferencesInRscChunks(next, '/next-dynamic/page')).toEqual([
      expect.stringContaining('app/next-dynamic/dynamic-client.tsx'),
    ])
  })
})
