import { nextTestSetup } from 'e2e-utils'
import fs from 'fs'
import path from 'path'
import type { NextAdapter } from 'next'
import { normalizePagePath } from 'next/dist/shared/lib/page-path/normalize-page-path'
import { denormalizePagePath } from 'next/dist/shared/lib/page-path/denormalize-page-path'
import { normalizeAppPath } from 'next/dist/shared/lib/router/utils/app-paths'

type Outputs = Parameters<NextAdapter['onBuildComplete']>[0]['outputs']

const PRERENDER_MANIFEST = 'prerender-manifest.json'

function walk(dir: string, files: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(file, files)
    else files.push(file)
  }
  return files
}

// Every route loads its own `prerender-manifest.json` at runtime, which the
// build writes after tracing. Each route's file trace must list the one that it
// loads, also when the route's entry file isn't named after the route (routes
// below a directory named `index`) and for automatically static pages, whose
// trace adapters still use (the `/404` output).

// This test accesses the filesystem, which is not available in deploy mode
// @force-gate !deploy
describe('per-route-prerender-manifest', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it.each([
    ['/index/handler', 'index handler'],
    ['/index/items/a', 'app index a'],
    ['/index/items/b', 'app index b'],
    ['/index/a', 'pages index a'],
    ['/index/b', 'pages index b'],
    ['/index', 'pages index index'],
    ['/index/foo', 'pages index foo'],
    ['/blog', 'pages blog index'],
    ['/api/index/1', 'api index 1'],
    ['/static', 'static page'],
  ])('serves %s', async (pathname, text) => {
    const res = await next.fetch(pathname)
    expect(res.status).toBe(200)
    expect(await res.text()).toContain(text)
  })

  it('serves a 404 for an unknown path', async () => {
    const res = await next.fetch('/does-not-exist')
    expect(res.status).toBe(404)
  })

  it('lists the prerender manifest of every route in its file trace', async () => {
    const serverDir = path.join(next.testDir, '.next', 'server')
    const files = walk(serverDir)

    const written = files
      .filter(
        (file) =>
          path.basename(file) === PRERENDER_MANIFEST &&
          /^(app|pages)([\\/]|$)/.test(path.relative(serverDir, file))
      )
      .map((file) => path.relative(serverDir, file).replace(/\\/g, '/'))
      .sort()
    expect(written).toEqual(
      expect.arrayContaining([
        'app/index/handler/prerender-manifest.json',
        'app/index/items/[slug]/prerender-manifest.json',
        'pages/404/prerender-manifest.json',
        'pages/api/index/[id]/prerender-manifest.json',
        'pages/index/[slug]/prerender-manifest.json',
        'pages/index/index/prerender-manifest.json',
        'pages/static/prerender-manifest.json',
      ])
    )

    const traced = new Set<string>()
    for (const traceFile of files.filter((file) =>
      /^(app|pages)[\\/].*\.nft\.json$/.test(path.relative(serverDir, file))
    )) {
      const trace: { files: string[] } = JSON.parse(
        fs.readFileSync(traceFile, 'utf8')
      )
      for (const file of trace.files) {
        if (path.basename(file) !== PRERENDER_MANIFEST) continue
        const resolved = path
          .relative(serverDir, path.resolve(path.dirname(traceFile), file))
          .replace(/\\/g, '/')
        // The complete manifest is in `.next`, not `.next/server`.
        if (resolved.startsWith('..')) continue
        traced.add(resolved)
      }
    }

    // Every listed manifest was written, and every written one is listed.
    expect([...traced].sort()).toEqual(written)
  })

  it('includes the prerender manifest that a route loads in its adapter output', async () => {
    const { outputs }: { outputs: Outputs } = await next.readJSON(
      'build-complete.json'
    )
    const distDir = path.join(next.testDir, '.next')

    const checked: string[] = []
    for (const [isApp, output] of [
      ...outputs.pages.map((o) => [false, o] as const),
      ...outputs.pagesApi.map((o) => [false, o] as const),
      ...outputs.appPages.map((o) => [true, o] as const),
      ...outputs.appRoutes.map((o) => [true, o] as const),
    ]) {
      if (output.runtime !== 'nodejs') continue
      // An adapter output for a route below a directory named `index` can name
      // an entry file that the bundler emitted under another name, and then has
      // no traced assets at all. That doesn't depend on the prerender manifest.
      if (!fs.existsSync(output.filePath)) continue

      const page = output.sourcePage.startsWith('/')
        ? output.sourcePage
        : `/${output.sourcePage}`
      // Where `RouteModule` loads it from.
      const manifest = path.join(
        distDir,
        'server',
        isApp
          ? path.join('app', normalizeAppPath(page).replace(/%5F/g, '_'))
          : path.join('pages', normalizePagePath(denormalizePagePath(page))),
        PRERENDER_MANIFEST
      )
      expect(fs.existsSync(manifest)).toBe(true)
      expect(
        Object.values(output.assets).map((p) => path.resolve(p))
      ).toContain(manifest)
      checked.push(page)
    }

    // The custom 404 page is automatically static.
    expect(checked).toEqual(
      expect.arrayContaining(['/404', '/index/items/[slug]/page'])
    )
  })
})
