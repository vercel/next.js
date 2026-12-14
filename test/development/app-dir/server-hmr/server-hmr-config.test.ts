import { join } from 'path'
import { nextTestSetup, FileRef } from 'e2e-utils'
import { retry } from 'next-test-utils'

// The server Fast Refresh opt-out only applies to Turbopack.
// @force-gate turbopack
describe('server-hmr config opt-out', () => {
  const { next } = nextTestSetup({
    files: {
      app: new FileRef(join(__dirname, 'app')),
    },
    nextConfig: {
      experimental: {
        turbopackServerFastRefresh: false,
      },
    },
  })

  it('re-evaluates unmodified dependencies when serverFastRefresh is disabled via config', async () => {
    const initial = await next.fetch('/api/with-dep').then((res) => res.json())
    expect(initial.routeVersion).toBe('v1')
    const initialDepEvaluatedAt = initial.depEvaluatedAt

    // Change only the route module, not the dependency
    await next.patchFile('app/api/with-dep/route.ts', (content) =>
      content.replace("'v1'", "'v2'")
    )

    await retry(async () => {
      const updated = await next
        .fetch('/api/with-dep')
        .then((res) => res.json())

      expect(updated.routeVersion).toBe('v2')

      // With server HMR disabled, the dependency SHOULD be re-evaluated
      // (full module graph is re-evaluated on changes)
      expect(updated.depEvaluatedAt).not.toBe(initialDepEvaluatedAt)
    })
  })
})

describe('server-hmr CLI/config conflict warning', () => {
  const { next, isNextDev } = nextTestSetup({
    files: {
      app: new FileRef(join(__dirname, 'app')),
    },
    nextConfig: {
      experimental: {
        turbopackServerFastRefresh: true,
      },
    },
    startArgs: ['--no-server-fast-refresh'],
  })

  if (!isNextDev) {
    it('should be skipped in production', () => {})
    return
  }

  it('should warn when CLI flag conflicts with config', async () => {
    // Trigger a page load so the server is fully started
    await next.render('/')

    expect(next.cliOutput).toContain(
      'The CLI flag "--no-server-fast-refresh" conflicts with "experimental.turbopackServerFastRefresh: true" in your Next.js config. The CLI flag will take precedence.'
    )
  })
})
