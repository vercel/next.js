import { nextTestSetup } from 'e2e-utils'
import fs from 'fs/promises'
import path from 'path'

// Regression test for https://github.com/vercel/next.js/issues/100326:
// After restoring `.next/cache` from a v1 build, changing both a stylesheet and
// a loader-tracked dependent file (`app/page.tsx`) to v2 must never invoke the
// loader with v1 source content, even when `TURBO_ENGINE_READ_CONCURRENCY=1`.
//
// @force-gate !deploy
// @force-gate turbopack
// @force-gate start
describe('turbopack-loader-stale-cache-restore', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  const traceDir = () => `${next.testDir}.trace`
  const traceFile = () => path.join(traceDir(), 'invocations.log')

  interface Invocation {
    pid: number
    inVersion: string
    diskVersion: string
    outVersion: string
    pageVersion: string
    mtimeMs: number
    cacheHit: boolean
    stale: boolean
  }

  async function resetToV1() {
    await fs.rm(path.join(next.testDir, '.next'), {
      recursive: true,
      force: true,
    })
    await fs.rm(traceDir(), { recursive: true, force: true })
    await writeVersion('v1')
  }

  async function writeVersion(version: 'v1' | 'v2' | 'v3', updateCss = true) {
    if (updateCss) {
      await fs.writeFile(
        path.join(next.testDir, 'app', 'globals.css'),
        `.repro-sheet {\n  --repro-stylesheet: "${version}";\n}\n`
      )
    }
    await fs.writeFile(
      path.join(next.testDir, 'app', 'page.tsx'),
      `export default function Page() {\n` +
        `  return (\n` +
        `    <main data-version="${version}" className="repro-sheet repro-page">\n` +
        `      ${version}\n` +
        `    </main>\n` +
        `  )\n` +
        `}\n`
    )
  }

  async function retainOnlyCache() {
    const nextDir = path.join(next.testDir, '.next')
    const entries = await fs.readdir(nextDir)
    for (const entry of entries) {
      if (entry !== 'cache') {
        await fs.rm(path.join(nextDir, entry), { recursive: true, force: true })
      }
    }
  }

  async function readAndClearInvocations(): Promise<Invocation[]> {
    const raw = await fs.readFile(traceFile(), 'utf8').catch(() => '')
    await fs.rm(traceFile(), { force: true })
    return raw
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  }

  async function emittedCss(): Promise<string> {
    const dir = path.join(next.testDir, '.next', 'static')
    let css = ''
    for (const file of await fs.readdir(dir, { recursive: true })) {
      if (file.endsWith('.css')) {
        css += await fs.readFile(path.join(dir, file), 'utf8')
      }
    }
    expect(css).not.toBe('')
    return css
  }

  async function runBuild(readConcurrency?: string) {
    const { exitCode, cliOutput } = await next.build({
      env: {
        TURBO_ENGINE_IGNORE_DIRTY: '1',
        TURBO_ENGINE_SNAPSHOT_MIN_ACTIVE_TIME_MILLIS: '0',
        TURBO_ENGINE_READ_CONCURRENCY: readConcurrency ?? '',
      },
    })
    expect({ exitCode, cliOutput }).toMatchObject({ exitCode: 0 })
  }

  afterAll(async () => {
    await fs.rm(traceDir(), { recursive: true, force: true })
  })

  it.each([
    ['1', '1'],
    ['default', undefined],
  ] as const)(
    'receives current source content after persistent cache restore (TURBO_ENGINE_READ_CONCURRENCY=%s)',
    async (_label, readConcurrency) => {
      await resetToV1()

      // Cold build of v1.
      await runBuild(readConcurrency)
      await expect(
        fs.access(path.join(next.testDir, '.next', 'cache', 'turbopack'))
      ).resolves.toBeUndefined()
      const coldInvocations = await readAndClearInvocations()
      expect(coldInvocations.length).toBeGreaterThan(0)
      expect(coldInvocations.filter((i) => i.stale)).toEqual([])
      const coldCss = await emittedCss()
      expect(coldCss).toMatch(/--repro-stylesheet:\s*"v1"/)
      expect(coldCss).toMatch(/--repro-page:\s*"v1"/)

      // Keep only `.next/cache`, then update both stylesheet and page to v2.
      await retainOnlyCache()
      await writeVersion('v2')

      // Warm build of v2 using the restored persistent cache.
      await runBuild(readConcurrency)
      const warmInvocations = await readAndClearInvocations()
      expect(warmInvocations.length).toBeGreaterThan(0)
      expect(warmInvocations.filter((i) => i.stale)).toEqual([])
      expect(warmInvocations.every((i) => i.inVersion === 'v2')).toBe(true)
      expect(warmInvocations.every((i) => i.outVersion === 'v2')).toBe(true)

      const warmCss = await emittedCss()
      expect(warmCss).toMatch(/--repro-stylesheet:\s*"v2"/)
      expect(warmCss).toMatch(/--repro-page:\s*"v2"/)
      expect(warmCss).not.toMatch(/--repro-stylesheet:\s*"v1"/)

      // Dependent-file-only change after another cache restore still invalidates
      // the loader and emits the updated page version with v2 stylesheet.
      await retainOnlyCache()
      await writeVersion('v3', false)
      await runBuild(readConcurrency)
      const depInvocations = await readAndClearInvocations()
      expect(depInvocations.length).toBeGreaterThan(0)
      expect(depInvocations.filter((i) => i.stale)).toEqual([])
      const depCss = await emittedCss()
      expect(depCss).toMatch(/--repro-stylesheet:\s*"v2"/)
      expect(depCss).toMatch(/--repro-page:\s*"v3"/)
    },
    240_000
  )
})

