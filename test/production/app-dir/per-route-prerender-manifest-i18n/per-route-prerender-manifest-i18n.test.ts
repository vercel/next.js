import { nextTestSetup } from 'e2e-utils'
import fs from 'fs'
import path from 'path'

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

// Each route loads its own prerender manifest, which its file trace lists. With
// i18n, the build replaces the entries of automatically static pages (like
// `/about` and `/404`) in the pages manifest with one per locale, but their
// route modules still load, and their traces still list, the manifest of the
// page itself. That these pages serve each locale is covered by
// `test/e2e/i18n-automatic-static-pages`.

// This test reads build output from the filesystem, which is not available in
// deploy mode.
// @force-gate !deploy
describe('per-route-prerender-manifest-i18n', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('writes the prerender manifest that each traced route loads', async () => {
    const serverDir = path.join(next.testDir, '.next', 'server')
    const traces = walk(path.join(serverDir, 'pages')).filter((file) =>
      file.endsWith('.nft.json')
    )

    const traced = new Map<string, string[]>()
    for (const traceFile of traces) {
      const trace: { files: string[] } = JSON.parse(
        fs.readFileSync(traceFile, 'utf8')
      )
      for (const file of trace.files) {
        if (!file.endsWith('_prerender-manifest.json')) continue
        const manifest = toPosix(
          path.relative(serverDir, path.resolve(path.dirname(traceFile), file))
        )
        const route = toPosix(path.relative(serverDir, traceFile)).replace(
          /\.js\.nft\.json$/,
          ''
        )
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
    const written = walk(path.join(serverDir, 'manifests', 'pages')).map(
      (file) => toPosix(path.relative(serverDir, file))
    )
    expect(written.filter((file) => !traced.has(file)).sort()).toEqual([])
  })
})
