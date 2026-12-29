import { nextTestSetup } from 'e2e-utils'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

describe('App Router layout extension priority', () => {
  const { next } = nextTestSetup({ files: __dirname })

  it('prefers layout.ts over layout.jsx with default pageExtensions', async () => {
    const $ = await next.render$('/')
    expect($('#layout').text()).toBe('ts')
  })
})

describe('App Router layout extension priority with a custom order', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    nextConfig: { pageExtensions: ['jsx', 'ts', 'tsx'] },
  })

  it('prefers layout.jsx over the lexically later layout.ts', async () => {
    const $ = await next.render$('/')
    expect($('#layout').text()).toBe('jsx')
  })
})

// Cache Components does not support runtime exports. Both layout-only tests
// above still run with Cache Components enabled.
// @force-gate !cacheComponents
describe('App Router layout extension priority with runtime exports', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    // Defer startup to the gated hook so deployments get the setup timeout.
    skipStart: true,
    overrideFiles: {
      'app/layout.ts':
        "export const runtime = 'nodejs'\n" +
        readFileSync(join(__dirname, 'app/layout.ts'), 'utf8'),
      'app/layout.jsx':
        "export const runtime = 'edge'\n" +
        readFileSync(join(__dirname, 'app/layout.jsx'), 'utf8'),
    },
  })

  beforeAll(async () => {
    await next.start()
  })

  it('uses the Node.js runtime from the selected layout, not the discarded layout', async () => {
    const $ = await next.render$('/')
    expect({
      layout: $('#layout').text(),
      runtime: $('#runtime').text(),
    }).toEqual({ layout: 'ts', runtime: 'nodejs' })
  })
})
