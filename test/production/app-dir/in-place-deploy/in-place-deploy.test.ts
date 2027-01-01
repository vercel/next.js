import { promises as fs } from 'fs'
import { join } from 'path'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

const PATHNAMES = [
  '/static',
  '/posts/prerendered',
  '/posts/runtime',
  '/feed/runtime',
  '/legacy/runtime',
]

// A deploy that copies a new build over an existing `.next` keeps the files the
// previous server wrote to `.next/server/route-cache`.
describe.each([
  // The harness sets the same deployment ID for both builds, which also makes
  // their build IDs equal.
  ['the same build and deployment ID', false],
  ['a new build ID', true],
])('in-place-deploy with %s', (_name, disableAutoSkewProtection) => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    disableAutoSkewProtection,
  })

  const routeCacheDir = () => join(next.testDir, '.next/server/route-cache')

  async function build(version: string) {
    await next.patchFile('version.txt', version)
    expect((await next.build()).exitCode).toBe(0)
  }

  async function getVersions() {
    const versions: Record<string, string> = {}
    for (const pathname of PATHNAMES) {
      // The query skips the in-memory index of static files.
      for (const url of [pathname, `${pathname}?cached`]) {
        const $ = await next.render$(url)
        versions[url] = $('#version').text()
      }
    }
    return versions
  }

  const allFrom = (version: string) =>
    Object.fromEntries(
      PATHNAMES.flatMap((pathname) => [
        [pathname, version],
        [`${pathname}?cached`, version],
      ])
    )

  const getRenderedAt = async () =>
    (await next.render$('/posts/runtime'))('#rendered-at').text()

  it('serves the new build instead of responses cached by the previous one', async () => {
    await build('v1')
    await next.start({ skipBuild: true })
    expect(await getVersions()).toEqual(allFrom('v1'))
    await retry(async () => {
      expect(
        (await next.fetch('/posts/runtime')).headers.get('x-nextjs-cache')
      ).toBe('HIT')
    })
    await next.stop()

    const retained = join(next.testDir, 'retained-route-cache')
    await fs.cp(routeCacheDir(), retained, { recursive: true })
    const [previousBuild] = await fs.readdir(retained)

    await build('v2')
    await fs.cp(retained, routeCacheDir(), { recursive: true })
    await next.start({ skipBuild: true })
    expect(await getVersions()).toEqual(allFrom('v2'))

    // The entries of the previous build don't pile up on disk.
    await retry(async () => {
      expect(await fs.readdir(routeCacheDir())).not.toContain(previousBuild)
    })
  })

  it('keeps the responses cached by the same build across a restart', async () => {
    const renderedAt = await getRenderedAt()
    await next.stop()
    await next.start({ skipBuild: true })
    expect(await getRenderedAt()).toBe(renderedAt)
  })
})
