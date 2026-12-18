import { nextTestSetup } from 'e2e-utils'
import { gate } from 'next-test-utils'

// The cache entry callbacks are request metadata that a deployment adapter
// passes to the entrypoint. A real deployment always uses the platform's own
// callbacks and cannot observe which one was dispatched, so this suite injects
// test callbacks into `next start` through the test-only
// `NEXT_PRIVATE_DEBUG_CACHE_ENTRY_HANDLERS` hook.
describe('on-cache-entry-v2', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: {
      NEXT_PRIVATE_DEBUG_CACHE_ENTRY_HANDLERS: './cache-entry-handlers.js',
    },
  })

  type Callbacks = 'onCacheEntry' | 'onCacheEntryV2' | 'both' | 'none'

  async function fetchWithCallbacks(pathname: string, callbacks: Callbacks) {
    const res = await next.fetch(pathname, {
      headers:
        callbacks === 'none' ? {} : { 'x-cache-entry-callbacks': callbacks },
    })
    expect(res.status).toBe(200)
    await res.text()
    return {
      cache: res.headers.get('x-nextjs-cache'),
      calls: res.headers.get('x-cache-entry-calls'),
    }
  }

  async function expectedCallback(callbacks: Callbacks) {
    if (callbacks === 'none') {
      return null
    }
    if (callbacks !== 'both') {
      return callbacks
    }
    // Adapters that pass both callbacks keep receiving the legacy callback
    // unless Cache Components is enabled.
    return (await gate((conditions) => conditions.cacheComponents))
      ? 'onCacheEntryV2'
      : 'onCacheEntry'
  }

  describe.each<Callbacks>(['onCacheEntryV2', 'onCacheEntry', 'both', 'none'])(
    'with %s',
    (callbacks) => {
      it('calls only the expected callback when a prerendered entry is looked up', async () => {
        const callback = await expectedCallback(callbacks)
        const { calls } = await fetchWithCallbacks('/static', callbacks)
        expect(calls).toBe(callback && `${callback} APP_PAGE /static`)
      })

      it('calls only the expected callback when an entry is generated and looked up', async () => {
        const callback = await expectedCallback(callbacks)
        const pathname = `/generated/${callbacks}`

        const generated = await fetchWithCallbacks(pathname, callbacks)
        expect(generated.cache).toBe('MISS')
        expect(generated.calls).toBe(
          callback && `${callback} APP_PAGE ${pathname}`
        )

        const cached = await fetchWithCallbacks(pathname, callbacks)
        expect(cached.cache).toBe('HIT')
        expect(cached.calls).toBe(
          callback && `${callback} APP_PAGE ${pathname}`
        )
      })
    }
  )
})
