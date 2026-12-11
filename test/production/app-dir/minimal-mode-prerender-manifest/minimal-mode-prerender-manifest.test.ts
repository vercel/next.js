import fs from 'node:fs'
import path from 'node:path'
import { load } from 'cheerio'
import { nextTestSetup } from 'e2e-utils'

// The fields of the per-route prerender manifest that a build with
// `experimental.minimalMode` keeps, because minimal mode reads them.
const MINIMAL_ROUTE_KEYS = [
  'renderingMode',
  'srcRoute',
  'dataRoute',
  '_isEnsureStaticPage',
]
const MINIMAL_DYNAMIC_ROUTE_KEYS = [
  'renderingMode',
  'fallback',
  'fallbackSourceRoute',
  'fallbackRouteParams',
  'remainingPrerenderableParams',
  'throwOnEmptyStaticShell',
  'dataRoute',
  'notFoundParams',
  '_isEnsureStaticPage',
]

type RouteManifest = {
  version: number
  routes: Record<string, Record<string, unknown>>
  dynamicRoutes: Record<string, Record<string, unknown>>
  notFoundRoutes: string[]
}

function pick(value: Record<string, unknown>, keys: string[]) {
  return Object.fromEntries(
    keys.filter((key) => key in value).map((key) => [key, value[key]])
  )
}

function walk(dir: string, files: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(file, files)
    else files.push(file)
  }
  return files
}

// This suite inspects the build output and serves the build from a
// self-hosted server in and out of minimal mode. A deployment can't do either:
// it always serves in minimal mode and doesn't expose the build output.
// Minimal mode is simulated with `NEXT_PRIVATE_MINIMAL_MODE`, and requests
// select the route with `x-matched-path` like a deployment's router does.
describe('minimal-mode-prerender-manifest', () => {
  const { next, skipped } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    skipDeployment: true,
  })

  if (skipped) return

  let routeManifests: Map<string, RouteManifest>

  beforeAll(async () => {
    const { exitCode, cliOutput } = await next.build()
    if (exitCode !== 0) {
      throw new Error(`next build failed:\n${cliOutput}`)
    }

    const manifestsDir = path.join(next.testDir, '.next/server/manifests')
    routeManifests = new Map(
      walk(manifestsDir)
        .filter((file) => file.endsWith('_prerender-manifest.json'))
        .map((file) => [
          path.relative(manifestsDir, file).split(path.sep).join('/'),
          JSON.parse(fs.readFileSync(file, 'utf8')) as RouteManifest,
        ])
    )
  })

  it('omits the fields only `next start` reads from the per-route manifests', async () => {
    const complete: RouteManifest = await next.readJSON(
      '.next/prerender-manifest.json'
    )

    const routes: Record<string, Record<string, unknown>> = {}
    const dynamicRoutes: Record<string, Record<string, unknown>> = {}
    for (const manifest of routeManifests.values()) {
      Object.assign(routes, manifest.routes)
      Object.assign(dynamicRoutes, manifest.dynamicRoutes)
      expect(manifest.version).toBe(complete.version)
      expect(manifest.notFoundRoutes).toEqual(complete.notFoundRoutes)
    }

    expect(Object.keys(routes)).toEqual(
      expect.arrayContaining(['/', '/gsp', '/posts/first', '/products/known'])
    )
    expect(Object.keys(dynamicRoutes)).toEqual(
      expect.arrayContaining(['/posts/[id]', '/products/[slug]'])
    )

    // Each entry is the complete entry, reduced to the fields minimal mode
    // reads.
    for (const [route, value] of Object.entries(routes)) {
      expect({ route, value }).toEqual({
        route,
        value: pick(complete.routes[route], MINIMAL_ROUTE_KEYS),
      })
    }
    for (const [route, value] of Object.entries(dynamicRoutes)) {
      expect({ route, value }).toEqual({
        route,
        value: pick(complete.dynamicRoutes[route], MINIMAL_DYNAMIC_ROUTE_KEYS),
      })
    }
  })

  it('keeps the complete prerender manifest', async () => {
    const manifest = await next.readJSON('.next/prerender-manifest.json')
    expect(manifest.routes['/gsp']).toMatchObject({
      initialRevalidateSeconds: 60,
    })
    expect(manifest.routes['/posts/first']).toMatchObject({
      initialRevalidateSeconds: 60,
      srcRoute: '/posts/[id]',
    })
  })

  it('refuses to serve the build outside of minimal mode', async () => {
    // `next start` reports that it's ready before it loads the build, and then
    // exits when the server can't be created.
    const { exitCode, cliOutput } = await next.runCommand(
      ['start', '--port', '0'],
      // A server that keeps running is killed, and fails the exit code check.
      { signal: AbortSignal.timeout(60_000) }
    )
    expect(exitCode).toBe(1)
    expect(cliOutput).toContain(
      'This build was created with `experimental.minimalMode` and can only be served in minimal mode.'
    )
  })

  it('refuses to serve the build when the config no longer enables minimal mode', async () => {
    const config = await next.readFile('next.config.ts')
    await next.patchFile('next.config.ts', `export default {}\n`)
    try {
      const { exitCode, cliOutput } = await next.runCommand(
        ['start', '--port', '0'],
        { signal: AbortSignal.timeout(60_000) }
      )
      expect(exitCode).toBe(1)
      expect(cliOutput).toContain(
        'This build was created with `experimental.minimalMode` and can only be served in minimal mode.'
      )
    } finally {
      await next.patchFile('next.config.ts', config)
    }
  })

  describe('in minimal mode', () => {
    beforeAll(async () => {
      await next.start({
        skipBuild: true,
        env: {
          NEXT_PRIVATE_MINIMAL_MODE: '1',
          NEXT_PRIVATE_TEST_HEADERS: '1',
        },
      })
    })

    afterAll(async () => {
      await next.stop()
    })

    async function render(pathname: string, matchedPath: string) {
      const res = await next.fetch(pathname, {
        headers: { 'x-matched-path': matchedPath },
      })
      expect(res.status).toBe(200)
      return load(await res.text())
    }

    it.each(['known', 'unlisted'])(
      'serves the App Router dynamic route for %s',
      async (slug) => {
        const $ = await render(`/products/${slug}`, '/products/[slug]')
        expect($('#slug').text()).toBe(slug)
      }
    )

    it('serves an App Router route handler', async () => {
      const res = await next.fetch('/handler', {
        headers: { 'x-matched-path': '/handler' },
      })
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('route handler')
    })

    it('serves a Pages Router ISR page', async () => {
      const $ = await render('/gsp', '/gsp')
      expect($('#value').text()).toBe('gsp')
    })

    it.each(['first', 'unlisted'])(
      'serves the Pages Router dynamic route for %s',
      async (id) => {
        const $ = await render(`/posts/${id}`, '/posts/[id]')
        expect($('#post').text()).toBe(id)
      }
    )
  })
})
