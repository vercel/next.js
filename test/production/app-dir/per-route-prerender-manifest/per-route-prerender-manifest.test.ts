import { nextTestSetup } from 'e2e-utils'
import fs from 'fs'
import path from 'path'
import type { NextAdapter } from 'next'
import { normalizePagePath } from 'next/dist/shared/lib/page-path/normalize-page-path'
import { denormalizePagePath } from 'next/dist/shared/lib/page-path/denormalize-page-path'
import { getPrerenderManifestRoutePath } from 'next/dist/shared/lib/page-path/prerender-manifest-route-path'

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

function toPosix(file: string) {
  return file.replace(/\\/g, '/')
}

// Every route loads its own `prerender-manifest.json` at runtime, which the
// build writes after tracing. Each route's file trace must list the one that it
// loads, also when the route's entry file isn't named after the route (routes
// below a directory named `index`) and for automatically static pages, whose
// trace adapters still use (the `/404` output). That routes at or below
// `/index` serve is covered by `test/e2e/per-route-prerender-manifest-index`.

// This test reads build output from the filesystem, which is not available in
// deploy mode, and uses its own adapter to record the adapter outputs.
// @force-gate !deploy
describe('per-route-prerender-manifest', () => {
  const { next, isTurbopack } = nextTestSetup({
    files: __dirname,
  })

  const serverDir = () => path.join(next.testDir, '.next', 'server')

  // The manifest that the route module of `page` loads (where `RouteModule`
  // loads it from), relative to `.next/server`.
  function expectedManifest(router: 'app' | 'pages', page: string) {
    return getPrerenderManifestRoutePath(
      router,
      router === 'pages' ? normalizePagePath(page) : page
    )
  }

  it('serves a route below a directory named index', async () => {
    const res = await next.fetch('/index/foo')
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('pages index foo')
  })

  it('writes the prerender manifests outside of the route output', async () => {
    const files = walk(serverDir()).map((file) =>
      toPosix(path.relative(serverDir(), file))
    )
    expect(
      files.filter(
        (file) =>
          /^(app|pages)\//.test(file) &&
          path.posix.basename(file) === PRERENDER_MANIFEST
      )
    ).toEqual([])
    expect(files).toEqual(
      expect.arrayContaining([
        'manifests/app/prerender-manifest.json',
        'manifests/app/index/handler/prerender-manifest.json',
        'manifests/app/index/items/[slug]/prerender-manifest.json',
        'manifests/pages/404/prerender-manifest.json',
        'manifests/pages/api/index/[id]/prerender-manifest.json',
        'manifests/pages/index/[slug]/prerender-manifest.json',
        // A literal segment with brackets isn't dynamic, so the page path
        // still gets the `/index` prefix.
        'manifests/pages/index/index/foo[bar]/prerender-manifest.json',
        'manifests/pages/index/index/foo/prerender-manifest.json',
        'manifests/pages/index/index/prerender-manifest.json',
        'manifests/pages/static/prerender-manifest.json',
      ])
    )
  })

  it('lists the prerender manifest of each route in its file trace', async () => {
    const pagesManifest: Record<string, string> = await next.readJSON(
      '.next/server/pages-manifest.json'
    )
    const appPathsManifest: Record<string, string> = await next.readJSON(
      '.next/server/app-paths-manifest.json'
    )
    const entries: Array<['app' | 'pages', string, string]> = [
      ...Object.entries(pagesManifest).map(
        ([page, file]) => ['pages', page, file] as ['pages', string, string]
      ),
      ...Object.entries(appPathsManifest).map(
        ([page, file]) => ['app', page, file] as ['app', string, string]
      ),
    ]

    const written = walk(path.join(serverDir(), 'manifests'))
      .map((file) => toPosix(path.relative(serverDir(), file)))
      .sort()

    const traced = new Set<string>()
    const checked: string[] = []
    for (const [router, page, file] of entries) {
      // `/_app` and `/_document` are not route modules and never load one.
      if (page === '/_app' || page === '/_document') continue
      // Automatically static pages map to their HTML, their trace is still
      // written next to where their JS would be.
      const traceFile = path.join(
        serverDir(),
        `${file.replace(/\.html$/, '.js')}.nft.json`
      )
      const trace: { files: string[] } = JSON.parse(
        fs.readFileSync(traceFile, 'utf8')
      )
      const tracedManifests = trace.files
        .filter((f) => path.posix.basename(toPosix(f)) === PRERENDER_MANIFEST)
        .map((f) =>
          toPosix(
            path.relative(serverDir(), path.resolve(path.dirname(traceFile), f))
          )
        )
        // The complete manifest is in `.next`, not `.next/server`.
        .filter((f) => !f.startsWith('..'))

      const expected = expectedManifest(router, page)
      expect({ router, page, tracedManifests }).toEqual({
        router,
        page,
        tracedManifests: [expected],
      })
      expect(fs.existsSync(path.join(serverDir(), expected))).toBe(true)
      traced.add(expected)
      checked.push(`${router}:${page}`)
    }

    // Every written manifest is loaded by some route.
    expect([...traced].sort()).toEqual(written)
    expect(checked).toEqual(
      expect.arrayContaining([
        'pages:/404',
        'pages:/static',
        'pages:/index/[slug]',
        'pages:/index/foo[bar]',
        'app:/index/handler/route',
        'app:/index/items/[slug]/page',
      ])
    )
  })

  it('includes the prerender manifest that a route loads in its adapter output', async () => {
    const { outputs }: { outputs: Outputs } = await next.readJSON(
      'build-complete.json'
    )

    // An adapter output for a route below a directory named `index` can name
    // an entry file that the bundler emitted under another name, and then has
    // no traced assets at all. That doesn't depend on the prerender manifest.
    const expectedMissing = isTurbopack
      ? ['/index/[slug]']
      : ['/index/handler/route']

    const checked: string[] = []
    const missing: string[] = []
    for (const [router, output] of [
      ...outputs.pages.map((o) => ['pages', o] as const),
      ...outputs.pagesApi.map((o) => ['pages', o] as const),
      ...outputs.appPages.map((o) => ['app', o] as const),
      ...outputs.appRoutes.map((o) => ['app', o] as const),
    ]) {
      if (output.runtime !== 'nodejs') continue
      const page = output.sourcePage.startsWith('/')
        ? output.sourcePage
        : `/${output.sourcePage}`
      if (!fs.existsSync(output.filePath)) {
        missing.push(page)
        continue
      }

      const manifest = path.join(
        serverDir(),
        expectedManifest(
          router,
          // `sourcePage` of a pages output can already be normalized.
          router === 'pages' ? denormalizePagePath(page) : page
        )
      )
      expect(fs.existsSync(manifest)).toBe(true)
      expect(
        Object.values(output.assets).map((p) => path.resolve(p))
      ).toContain(manifest)
      checked.push(page)
    }

    // A route can have several outputs (e.g. a route handler and its
    // prerender), so compare the distinct routes.
    expect([...new Set(missing)].sort()).toEqual(expectedMissing)
    // The custom 404 page is automatically static.
    expect(checked).toEqual(
      expect.arrayContaining(['/404', '/index/items/[slug]/page'])
    )
  })
})
