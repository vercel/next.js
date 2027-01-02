import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { expected, type Entry } from './lib/cycles'

const entries = Object.keys(expected) as Entry[]

// `experimental.turbopackChunking.asyncChunkingMode` (client) and `serverAsyncChunkingMode`
// (Node.js and edge). `undefined` keeps the defaults.
const modes = [undefined, 'nested', 'flat', 'single'] as const

describe.each(modes)('turbopack-async-chunking-mode (%s)', (mode) => {
  const { next } = nextTestSetup({
    files: __dirname,
    overrideFiles: mode
      ? {
          'next.config.ts': `
            import type { NextConfig } from 'next'

            const nextConfig: NextConfig = {
              experimental: {
                turbopackChunking: {
                  asyncChunkingMode: '${mode}',
                  serverAsyncChunkingMode: '${mode}',
                },
              },
            }

            export default nextConfig
          `,
        }
      : undefined,
  })

  // Each entry is walked first in a fresh page, so every one of them enters the `import()`
  // cycles through a different async parent.
  it.each(entries)(
    'should load the import() cycles in the browser through %s',
    async (entry) => {
      const browser = await next.browser('/')
      await browser.elementByCss(`#walk-${entry}`).click()
      await retry(async () => {
        expect(await browser.elementByCss(`#result-${entry}`).text()).toBe(
          expected[entry]
        )
      })
      // Then through all others, after the first walk loaded parts of the cycles.
      for (const other of entries) {
        await browser.elementByCss(`#walk-${other}`).click()
        await retry(async () => {
          expect(await browser.elementByCss(`#result-${other}`).text()).toBe(
            expected[other]
          )
        })
      }
    }
  )

  it('should load the import() cycles in a server component', async () => {
    const $ = await next.render$('/server')
    for (const entry of entries) {
      expect($(`#result-${entry}`).text()).toBe(expected[entry])
    }
  })

  it('should load the import() cycles in the edge runtime', async () => {
    const res = await next.fetch('/api/edge')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(expected)
  })
})
