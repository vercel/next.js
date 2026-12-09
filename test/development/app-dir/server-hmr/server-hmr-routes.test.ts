import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// Server HMR is a Turbopack-only feature
// @force-gate turbopack
describe('server-hmr', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: { NEXT_TEST_SERVER_HMR_DIFFING: '1' },
  })

  describe('source maps', () => {
    it("stack frames from eval'd HMR modules point to original source locations", async () => {
      await next.fetch('/sourcemaps').catch(() => {})

      await next.patchFile('app/sourcemaps/page.tsx', (content) =>
        content.replace('hmr-trigger: 0', 'hmr-trigger: 1')
      )

      const outputLengthBeforeFetch = next.cliOutput.length
      await next.fetch('/sourcemaps').catch(() => {})

      await retry(async () => {
        expect(next.cliOutput.slice(outputLengthBeforeFetch)).toContain(
          'hmr-sourcemap-test-error'
        )
      })

      const outputAfterHmr = next.cliOutput.slice(outputLengthBeforeFetch)

      // Without proper sourcemaps, the stack frame doesn't include the accurate file number
      expect(outputAfterHmr).toMatch(/page\.tsx:4:9/)
    })
  })

  describe('metadata route hmr', () => {
    it('does not prevent page hmr when metadata route has been loaded', async () => {
      // Load the manifest route first. This causes the manifest runtime to
      // register its __turbopack_server_hmr_apply__ on globalThis, which
      // would overwrite the page's handler if the multi-cast registry is
      // broken.
      await next.fetch('/manifest.webmanifest')

      const browser = await next.browser('/module-preservation')

      // Patch the page to a known unique string regardless of prior test state
      await next.patchFile('app/module-preservation/page.tsx', (content) =>
        content.replace(/<p id="greeting">.*?<\/p>/, () => {
          return '<p id="greeting">metadata-hmr-test-initial</p>'
        })
      )

      await retry(async () => {
        const text = await browser.elementByCss('#greeting').text()
        expect(text).toBe('metadata-hmr-test-initial')
      })

      await next.patchFile('app/module-preservation/page.tsx', (content) =>
        content.replace(
          'metadata-hmr-test-initial',
          'metadata-hmr-test-updated'
        )
      )

      await retry(async () => {
        const text = await browser.elementByCss('#greeting').text()
        expect(text).toBe('metadata-hmr-test-updated')
      })
    })

    it('reflects manifest dep changes on fetch/refresh', async () => {
      const initial = await next
        .fetch('/manifest.webmanifest')
        .then((res) => res.json())
      expect(initial.name).toBe('Version 0')

      await next.patchFile('app/manifest-dep.ts', (content) =>
        content.replace('Version 0', 'Version 1')
      )

      await retry(async () => {
        const updated = await next
          .fetch('/manifest.webmanifest')
          .then((res) => res.json())
        expect(updated.name).toBe('Version 1')
      })
    })

    it('does not re-evaluate an unmodified dep when manifest changes', async () => {
      const initial = await next
        .fetch('/manifest.webmanifest')
        .then((res) => res.json())
      const initialDepEvaluatedAt = initial.depEvaluatedAt

      // Patch manifest.ts itself, not the dep module
      await next.patchFile('app/manifest.ts', (content) =>
        content.replace('_hmrTrigger = 0', '_hmrTrigger = 1')
      )

      await retry(async () => {
        const updated = await next
          .fetch('/manifest.webmanifest')
          .then((res) => res.json())
        // manifest.ts should have been re-evaluated (new timestamp)
        expect(updated.manifestEvaluatedAt).not.toBe(
          initial.manifestEvaluatedAt
        )
        // manifest-dep.ts should NOT have been re-evaluated
        expect(updated.depEvaluatedAt).toBe(initialDepEvaluatedAt)
      })
    })
  })

  describe('route handler hmr', () => {
    function getText(res: Response) {
      return res.ok
        ? res.text()
        : Promise.reject(
            new Error('Failed to fetch route handler: ' + res.status)
          )
    }

    it('reflects route handler changes on fetch/refresh', async () => {
      const initial = await next.fetch('/api/hello').then(getText)
      expect(initial).toBe('version: 0')

      await next.patchFile('app/api/hello/route.ts', (content) =>
        content.replace('version: 0', 'version: 1')
      )

      await retry(async () => {
        const updated = await next.fetch('/api/hello').then(getText)
        expect(updated).toBe('version: 1')
      })
    })

    it('does not re-evaluate an unmodified dependency when route changes', async () => {
      const initial = await next
        .fetch('/api/with-dep')
        .then((res) => res.json())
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

        // The route change should be reflected in the response
        expect(updated.routeVersion).toBe('v2')

        // The unmodified dependency should NOT have been re-evaluated
        expect(updated.depEvaluatedAt).toBe(initialDepEvaluatedAt)
      })
    })
  })

  describe('new export on an already-evaluated module', () => {
    async function fetchJson(pathname: string) {
      const res = await next.fetch(pathname)
      expect(res.status).toBe(200)
      return res.json()
    }

    it('exposes the new export to a newly added route handler', async () => {
      const initial = await fetchJson('/api/new-export/alpha')
      expect(initial.result).toBe('alpha:x')
      const outputLengthBeforePatch = next.cliOutput.length

      await next.patchFile(
        'app/api/new-export/shared.ts',
        (content) =>
          content +
          `
export function gamma(input: string) {
  return 'gamma:' + input
}
`,
        async () => {
          await next.patchFile(
            'app/api/new-export/gamma/route.ts',
            `import { gamma } from '../shared'
import { evaluatedAt } from '../unmodified'

export async function GET() {
  return Response.json({ result: gamma('h'), evaluatedAt })
}
`,
            async () => {
              // The first request to the new route compiles it, which can take
              // most of the default retry duration.
              await retry(async () => {
                expect(await fetchJson('/api/new-export/gamma')).toEqual({
                  result: 'gamma:h',
                  // The unmodified module should NOT have been re-evaluated
                  evaluatedAt: initial.evaluatedAt,
                })
              }, 10000)
              expect(
                next.cliOutput.slice(outputLengthBeforePatch)
              ).not.toContain('is not a function')
            }
          )
        }
      )
    })

    // `'use cache'` requires Cache Components.
    // @force-gate cacheComponents
    it('exposes a new `use cache` export to a newly added route handler', async () => {
      expect(await fetchJson('/api/new-export-cached/alpha')).toEqual({
        result: 'alpha:x',
      })
      const outputLengthBeforePatch = next.cliOutput.length

      await next.patchFile(
        'app/api/new-export-cached/shared.ts',
        (content) =>
          content +
          `
export async function gamma(input: string) {
  'use cache'
  return 'gamma:' + input
}
`,
        async () => {
          await next.patchFile(
            'app/api/new-export-cached/gamma/route.ts',
            `import { gamma } from '../shared'

export async function GET() {
  return Response.json({ result: await gamma('h') })
}
`,
            async () => {
              await retry(async () => {
                expect(await fetchJson('/api/new-export-cached/gamma')).toEqual(
                  { result: 'gamma:h' }
                )
              })
              expect(
                next.cliOutput.slice(outputLengthBeforePatch)
              ).not.toContain('is not a function')
            }
          )
        }
      )
    })
  })
})
