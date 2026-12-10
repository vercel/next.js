import { nextTestSetup } from 'e2e-utils'
import fs from 'fs'
import path from 'path'

// Each route loads its own prerender manifest, which its file trace lists. With
// i18n, the build replaces the entries of automatically static pages (like
// `/about` and `/404`) in the pages manifest with one per locale, but their
// route modules still load, and their traces still list, the manifest of the
// page itself.
describe('per-route-prerender-manifest-i18n', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  async function expectPage(pathname: string, text: string, status = 200) {
    const res = await next.fetch(pathname)
    expect(res.status).toBe(status)
    expect(await res.text()).toContain(text)
  }

  it('serves automatically static pages in each locale', async () => {
    await expectPage('/', 'i18n index page')
    await expectPage('/fr', 'i18n index page')
    await expectPage('/about', 'i18n about page')
    await expectPage('/fr/about', 'i18n about page')
  })

  it('serves a server-rendered page in each locale', async () => {
    await expectPage('/gssp', 'i18n gssp page en')
    await expectPage('/fr/gssp', 'i18n gssp page fr')
  })

  it('serves the custom 404 page', async () => {
    await expectPage('/missing', 'i18n not found page', 404)
  })

  // Reads the build output from the filesystem, which only `next build` writes
  // locally (not dev, and deployments build remotely).
  // @force-gate start
  it('writes the prerender manifest that each traced route loads', async () => {
    const serverDir = path.join(next.testDir, '.next', 'server')
    const traces: string[] = []
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(file)
        else if (entry.name.endsWith('.nft.json')) traces.push(file)
      }
    }
    walk(path.join(serverDir, 'pages'))

    const traced = new Map<string, string[]>()
    for (const traceFile of traces) {
      const trace: { files: string[] } = JSON.parse(
        fs.readFileSync(traceFile, 'utf8')
      )
      for (const file of trace.files) {
        if (!file.endsWith('_prerender-manifest.json')) continue
        const manifest = path
          .relative(serverDir, path.resolve(path.dirname(traceFile), file))
          .replace(/\\/g, '/')
        const route = path
          .relative(serverDir, traceFile)
          .replace(/\\/g, '/')
          .replace(/\.js\.nft\.json$/, '')
        traced.set(manifest, [...(traced.get(manifest) ?? []), route])
      }
    }

    expect([...traced.keys()]).toEqual(
      expect.arrayContaining([
        'manifests/pages/about/page_prerender-manifest.json',
        'manifests/pages/404/page_prerender-manifest.json',
        'manifests/pages/gssp/page_prerender-manifest.json',
      ])
    )
    const missing = [...traced]
      .filter(([manifest]) => !fs.existsSync(path.join(serverDir, manifest)))
      .map(([manifest, routes]) => ({ manifest, routes }))
    expect(missing).toEqual([])

    // The build doesn't write manifests that no route loads, like ones for
    // the per-locale paths of automatically static pages.
    const written: string[] = []
    const walkManifests = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name)
        if (entry.isDirectory()) walkManifests(file)
        else written.push(path.relative(serverDir, file).replace(/\\/g, '/'))
      }
    }
    walkManifests(path.join(serverDir, 'manifests', 'pages'))
    expect(written.filter((file) => !traced.has(file)).sort()).toEqual([])
  })
})
