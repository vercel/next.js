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

// Production builds write compact manifests, but `next dev` keeps writing
// formatted manifests, which are easier to read when debugging.
// @force-gate turbopack
describe('manifest-formatting-dev', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('writes formatted manifests', async () => {
    const $ = await next.render$('/')
    expect($('p').text()).toBe('hello world')

    const distDir = path.join(next.testDir, '.next', 'dev')
    // Merged from the manifests of all entries.
    expect(
      fs.readFileSync(path.join(distDir, 'build-manifest.json'), 'utf8')
    ).toContain('\n  ')
    // Written by Turbopack for each entry.
    const entryManifests = walk(path.join(distDir, 'server', 'app')).filter(
      (file) => path.basename(file) === 'app-paths-manifest.json'
    )
    expect(entryManifests.length).toBeGreaterThan(0)
    for (const file of entryManifests) {
      expect(fs.readFileSync(file, 'utf8')).toContain('\n  ')
    }
  })
})
