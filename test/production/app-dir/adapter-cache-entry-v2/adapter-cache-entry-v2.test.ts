import { join } from 'node:path'
import { nextTestSetup } from 'e2e-utils'
import {
  fetchViaHTTP,
  findPort,
  initNextServerScript,
  killApp,
} from 'next-test-utils'

describe('adapter-cache-entry-v2', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  async function withAdapterServer(fn: (port: number) => Promise<void>) {
    const port = await findPort()
    const server = await initNextServerScript(
      join(next.testDir, 'server.cjs'),
      /Adapter test server ready/,
      {
        ...process.env,
        NODE_ENV: 'production',
        PORT: String(port),
      },
      undefined,
      { cwd: next.testDir, shouldRejectOnError: true }
    )
    try {
      await fn(port)
    } finally {
      await killApp(server)
    }
  }

  beforeAll(async () => {
    await next.build()
  })

  it('calls onCacheEntryV2 across static, ISR, and RSC requests without requiring cacheComponents', async () => {
    await withAdapterServer(async (port) => {
      for (const path of ['/static', '/isr']) {
        for (const minimalMode of ['0', '1']) {
          const res = await fetchViaHTTP(port, path, undefined, {
            headers: {
              'x-test-mode': 'v2-only',
              'x-test-minimal-mode': minimalMode,
            },
          })
          expect(res.status).toBe(200)
          expect(res.headers.get('x-cache-callbacks')).toBe('onCacheEntryV2')
          expect(res.headers.get('x-cache-entry-meta-url')).toBe(path)
        }
      }

      const rscRes = await fetchViaHTTP(port, '/static', undefined, {
        headers: {
          rsc: '1',
          'x-test-mode': 'v2-only',
          'x-test-minimal-mode': '1',
        },
      })
      expect(rscRes.status).toBe(200)
      expect(rscRes.headers.get('x-cache-callbacks')).toBe('onCacheEntryV2')
      expect(rscRes.headers.get('x-cache-entry-meta-url')).toBe('/static')
    })
  })

  it('prefers onCacheEntryV2 over deprecated onCacheEntry when both are provided', async () => {
    await withAdapterServer(async (port) => {
      const res = await fetchViaHTTP(port, '/static', undefined, {
        headers: {
          'x-test-mode': 'both',
          'x-test-minimal-mode': '1',
          'x-test-short-circuit': '1',
        },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('x-cache-callbacks')).toBe('onCacheEntryV2')
      expect(res.headers.get('x-handled-by')).toBe('onCacheEntryV2')
      expect(await res.text()).toContain('static')
    })
  })

  it('falls back to deprecated onCacheEntry when onCacheEntryV2 is not provided', async () => {
    await withAdapterServer(async (port) => {
      const res = await fetchViaHTTP(port, '/static', undefined, {
        headers: {
          'x-test-mode': 'v1-only',
          'x-test-minimal-mode': '0',
        },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('x-cache-callbacks')).toBe('onCacheEntry')
    })
  })
})
