import { nextTestSetup } from 'e2e-utils'
import { retry, waitFor } from 'next-test-utils'

// Server HMR is a Turbopack-only feature
// @force-gate turbopack
describe('server-hmr', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: { NEXT_TEST_SERVER_HMR_DIFFING: '1' },
  })

  describe('module preservation', () => {
    it('does not evaluate a changed server module until the next request', async () => {
      const browser = await next.browser('/lazy-rebuild')
      await retry(async () => {
        expect(await browser.elementByCss('#value').text()).toBe('initial')
      })

      await browser.eval(() => {
        const originalFetch = window.fetch
        window.fetch = (input, init) => {
          const headers = new Headers(init?.headers)
          if (headers.get('next-hmr-refresh') === '1') {
            // TODO(as-any): pre-existing cast, not yet reviewed
            // eslint-disable-next-line @next/internal/no-as-any
            ;(window as any).__didBlockHmrRequest = true
            return new Promise(() => {})
          }
          return originalFetch(input, init)
        }
      })

      const evaluationMarker = 'lazy-rebuild-probe evaluated'
      const outputLengthBeforePatch = next.cliOutput.length

      await next.patchFile('app/lazy-rebuild/probe.js', (content) =>
        content.replace(
          "export const value = 'initial'",
          "export const value = 'updated'"
        )
      )

      await retry(async () => {
        expect(
          // TODO(as-any): pre-existing cast, not yet reviewed
          // eslint-disable-next-line @next/internal/no-as-any
          await browser.eval(() => (window as any).__didBlockHmrRequest)
        ).toBe(true)
      })
      expect(next.cliOutput.slice(outputLengthBeforePatch)).not.toContain(
        evaluationMarker
      )

      const response = await next.fetch('/lazy-rebuild')
      expect(await response.text()).toContain('updated')
      await retry(async () => {
        expect(next.cliOutput.slice(outputLengthBeforePatch)).toContain(
          evaluationMarker
        )
      })
    })

    it('only evaluates the last visited page when a shared module changes', async () => {
      const browser = await next.browser('/lazy-pages/0')
      for (let page = 1; page < 3; page++) {
        await browser.loadPage(`${next.url}/lazy-pages/${page}`)
      }
      expect(await browser.elementByCss('#value').text()).toBe('2: rev-0')

      const outputLengthBeforePatch = next.cliOutput.length
      await next.patchFile('app/lazy-pages/shared.ts', (content) =>
        content.replace(
          "export const revision = 'rev-0'",
          "export const revision = 'rev-1'"
        )
      )

      await retry(async () => {
        expect(await browser.elementByCss('#value').text()).toBe('2: rev-1')
      })
      await waitFor(1000)

      const outputAfterPatch = next.cliOutput.slice(outputLengthBeforePatch)
      const evaluatedPages = Array.from(
        outputAfterPatch.matchAll(/lazy-server-hmr-page-(\d+) evaluated/g),
        (match) => Number(match[1])
      )
      expect(new Set(evaluatedPages)).toEqual(new Set([2]))
      const diffedPages = Array.from(
        outputAfterPatch.matchAll(
          /Diffing server HMR entry lazy-pages\/(\d+)\/page/g
        ),
        (match) => Number(match[1])
      )
      expect(new Set(diffedPages)).toEqual(new Set([2]))
    })

    it('does not re-evaluate an unmodified module when page module changes', async () => {
      const browser = await next.browser('/module-preservation')

      // Wait for initial render with module timestamp
      await retry(async () => {
        const text = await browser.elementByCss('#module-eval-time').text()
        expect(text).toMatch(/Module Evaluated At: \d+/)
      })

      // Capture the initial module evaluation timestamp
      const initialModuleEvalTime = await browser
        .elementByCss('#module-eval-time')
        .text()

      // Make a change to the page that doesn't affect the unmodified module
      await next.patchFile('app/module-preservation/page.tsx', (content) =>
        content.replace('hello world', 'hello universe')
      )

      // Wait for HMR to apply and verify the page updated
      await retry(async () => {
        const text = await browser.elementByCss('#greeting').text()
        expect(text).toBe('hello universe')
      })

      // The unmodified module should NOT have been re-evaluated (same timestamp)
      const newModuleEvalTime = await browser
        .elementByCss('#module-eval-time')
        .text()
      expect(newModuleEvalTime).toBe(initialModuleEvalTime)
    })

    it('does not re-evaluate an unmodified module after recovering from a compile error', async () => {
      const pagePath = 'app/module-preservation/page.tsx'
      const originalPage = await next.readFile(pagePath)
      const browser = await next.browser('/module-preservation')

      await retry(async () => {
        const text = await browser.elementByCss('#module-eval-time').text()
        expect(text).toMatch(/Module Evaluated At: \d+/)
      })

      const initialModuleEvalTime = await browser
        .elementByCss('#module-eval-time')
        .text()

      // Remove the closing function brace to trigger a server compile error.
      await next.patchFile(pagePath, originalPage.replace(/\n}\s*$/, ''))

      try {
        await expect(browser).toDisplayRedbox(`
           {
             "description": "Expected '}', got '<eof>'",
             "environmentLabel": null,
             "label": "Build Error",
             "source": "./app/module-preservation/page.tsx (12:4)\n           Error: Expected '}', got '<eof>'\n           > 12 |   )\n                |    ^",
             "stack": [],
           }
          `)

        await next.patchFile(
          pagePath,
          originalPage.replace(
            /<p id="greeting">.*?<\/p>/,
            '<p id="greeting">hello recovered</p>'
          )
        )

        await retry(async () => {
          const greeting = await browser.elementByCss('#greeting').text()
          expect(greeting).toBe('hello recovered')
        })

        // A full server module cache clear would re-evaluate the unchanged
        // dependency and change this timestamp.
        const newModuleEvalTime = await browser
          .elementByCss('#module-eval-time')
          .text()
        expect(newModuleEvalTime).toBe(initialModuleEvalTime)
      } finally {
        await next.patchFile(pagePath, originalPage)
      }
    })

    it('re-evaluates a module when the module itself changes', async () => {
      const browser = await next.browser('/module-preservation')

      // Wait for initial render
      await retry(async () => {
        const text = await browser.elementByCss('#module-eval-time').text()
        expect(text).toMatch(/Module Evaluated At: \d+/)
      })

      // Capture the initial module evaluation timestamp
      const initialModuleEvalTime = await browser
        .elementByCss('#module-eval-time')
        .text()

      // Make a change to the module itself to trigger re-evaluation
      await next.patchFile('app/unmodified-module.ts', (content) =>
        content.replace('_hmrTrigger = 0', '_hmrTrigger = 1')
      )

      // Wait for HMR to apply - the module should be re-evaluated
      // and the timestamp should change
      await retry(async () => {
        // Refresh to trigger re-evaluation of changed modules
        await browser.refresh()
        const newModuleEvalTime = await browser
          .elementByCss('#module-eval-time')
          .text()
        expect(newModuleEvalTime).not.toBe(initialModuleEvalTime)
      })
    })
  })
})
