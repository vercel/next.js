import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

const FALLBACK_MARKER = '[Server HMR] Test hook: forcing full re-evaluation'

// Server HMR is a Turbopack-only feature
// @force-gate turbopack
describe('server-hmr-fallback', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: {
      // Test-only hook: the first server HMR update pulled for this route
      // takes the full re-evaluation fallback instead of being applied.
      NEXT_TEST_SERVER_HMR_FORCE_REEVALUATION: 'api/force-reeval/route.js',
    },
  })

  // Reads the server-rendered text, not the hydrated DOM.
  async function getRenderedText() {
    const $ = await next.render$('/')
    return {
      shared: $('#shared-text').text(),
      client: $('#client-text').text(),
    }
  }

  async function setRevision(
    revision: string,
    files: Array<'shared' | 'client'>
  ) {
    if (files.includes('shared')) {
      await next.patchFile(
        'app/shared.ts',
        `export const SHARED = 'SHARED_${revision}'\n`
      )
    }
    if (files.includes('client')) {
      await next.patchFile(
        'app/client.tsx',
        `'use client'\n\nexport default function Client() {\n  return <p id="client-text">CLIENT_${revision}</p>\n}\n`
      )
    }
  }

  it('serves current Client Component output for a page loaded before a fallback on another route', async () => {
    expect(await getRenderedText()).toEqual({
      shared: 'SHARED_V1',
      client: 'CLIENT_V1',
    })
    expect(await (await next.fetch('/api/force-reeval')).json()).toEqual({
      shared: 'SHARED_V1',
    })

    // The page pulls this update in place. The route handler's pull of the
    // same update takes the full re-evaluation fallback.
    await setRevision('V2', ['shared', 'client'])
    await retry(async () => {
      expect(await getRenderedText()).toEqual({
        shared: 'SHARED_V2',
        client: 'CLIENT_V2',
      })
    })
    const outputBeforeFallback = next.cliOutput.length
    await retry(async () => {
      expect(await (await next.fetch('/api/force-reeval')).json()).toEqual({
        shared: 'SHARED_V2',
      })
    })
    await retry(async () => {
      expect(next.cliOutput.slice(outputBeforeFallback)).toContain(
        FALLBACK_MARKER
      )
    })

    // The page was loaded before the fallback. Render it once more, then edit
    // its Client Component: the next render must use the current Client
    // Component, not the one from before the fallback.
    expect(await getRenderedText()).toEqual({
      shared: 'SHARED_V2',
      client: 'CLIENT_V2',
    })
    await setRevision('V3', ['client'])
    await retry(async () => {
      expect(await getRenderedText()).toEqual({
        shared: 'SHARED_V2',
        client: 'CLIENT_V3',
      })
    })

    // Regular server HMR keeps working afterwards.
    await setRevision('V4', ['shared', 'client'])
    await retry(async () => {
      expect(await getRenderedText()).toEqual({
        shared: 'SHARED_V4',
        client: 'CLIENT_V4',
      })
    })
    expect(await (await next.fetch('/api/force-reeval')).json()).toEqual({
      shared: 'SHARED_V4',
    })
  })
})
