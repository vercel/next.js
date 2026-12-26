import path from 'path'
import { FileRef, nextTestSetup } from 'e2e-utils'
import type { NextAdapter } from 'next'

type BuildComplete = Parameters<NextAdapter['onBuildComplete']>[0]

function expectDistinctRscFallbacks(outputs: BuildComplete['outputs']) {
  const fallbacks = outputs.staticFiles
    .filter((output) => output.filePath.endsWith('rsc-fallback.json'))
    .map((output) => output.pathname)
    .filter((pathname) => /^\/index[/.]/.test(pathname))

  expect(fallbacks.sort()).toEqual([
    '/index.rsc',
    '/index/index.rsc',
    '/index/index/prerendered.rsc',
  ])
}

// These tests read adapter outputs from a local production build.
// @force-gate start
describe('adapter-pages-index', () => {
  describe('SSR', () => {
    const { next } = nextTestSetup({
      files: __dirname,
    })

    it('emits distinct RSC fallbacks for the root and routes under /index', async () => {
      const { outputs }: BuildComplete = await next.readJSON(
        'build-complete.json'
      )
      expectDistinctRscFallbacks(outputs)
    })
  })

  describe('auto-static root and SSG index', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      overrideFiles: {
        'pages/index.tsx': new FileRef(
          path.join(__dirname, 'fixtures/auto-static-index.tsx')
        ),
        'pages/index/index.tsx': new FileRef(
          path.join(__dirname, 'pages/index/prerendered.tsx')
        ),
      },
    })

    it('emits distinct HTML outputs for / and /index', async () => {
      const { outputs }: BuildComplete = await next.readJSON(
        'build-complete.json'
      )
      const root = outputs.staticFiles.find((output) => output.pathname === '/')
      expect(root?.filePath).toBe(
        path.join(next.testDir, '.next/server/pages/index.html')
      )
      expect(outputs.prerenders.map((output) => output.pathname)).toContain(
        '/index'
      )
      expectDistinctRscFallbacks(outputs)
    })
  })

  describe('SSG', () => {
    const prerenderedPage = new FileRef(
      path.join(__dirname, 'pages/index/prerendered.tsx')
    )
    const { next } = nextTestSetup({
      files: __dirname,
      overrideFiles: {
        'pages/index.tsx': prerenderedPage,
        'pages/index/index.tsx': prerenderedPage,
      },
    })

    it('emits distinct HTML, JSON, and RSC outputs for the root and routes under /index', async () => {
      const { buildId, outputs }: BuildComplete = await next.readJSON(
        'build-complete.json'
      )
      expectDistinctRscFallbacks(outputs)
      expect(outputs.prerenders.map((output) => output.pathname)).toEqual(
        expect.arrayContaining([
          '/',
          '/index',
          `/_next/data/${buildId}/index.json`,
          `/_next/data/${buildId}/index/index.json`,
        ])
      )
    })
  })
})
