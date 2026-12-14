import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import fs from 'fs/promises'
import path from 'path'

// A webpack loader reports the files it read only after it finished. When such
// a file changes in between, Turbopack must not keep (and persist) the output
// that was computed from the old content.
//
// This runs `next build` against a mutated local fixture, so it can't run in
// deploy mode.
// @force-gate !deploy
// @force-gate turbopack
// @force-gate start
describe('turbopack-loader-dependency-race', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  const env = {
    // Persist even a tiny snapshot so the assertions don't depend on the
    // minimum-compilation-time threshold.
    TURBO_ENGINE_IGNORE_DIRTY: '1',
    TURBO_ENGINE_SNAPSHOT_MIN_ACTIVE_TIME_MILLIS: '0',
  }

  const syncDir = () => `${next.testDir}.sync`
  const sidecars = {
    dep: () => path.join(next.testDir, 'app', 'sidecar.txt'),
    ctx: () => path.join(next.testDir, 'app', 'ctx', 'nested', 'inner.txt'),
  }

  afterAll(async () => {
    await fs.rm(syncDir(), { recursive: true, force: true })
  })

  async function reset() {
    await fs.rm(path.join(next.testDir, '.next'), {
      recursive: true,
      force: true,
    })
    await fs.rm(syncDir(), { recursive: true, force: true })
    await fs.mkdir(syncDir(), { recursive: true })
    for (const [name, file] of Object.entries(sidecars)) {
      await fs.writeFile(file(), `.${name}-initial { color: blue; }\n`)
      // Make it look like the files were last edited long ago.
      const past = new Date(Date.now() - 24 * 60 * 60 * 1000)
      await fs.utimes(file(), past, past)
    }
  }

  async function loaderRuns() {
    const log = await fs
      .readFile(path.join(syncDir(), 'runs.log'), 'utf8')
      .catch(() => '')
    await fs.rm(path.join(syncDir(), 'runs.log'), { force: true })
    const lines = log.split('\n').filter(Boolean)
    return {
      dep: lines.filter((l) => l === 'dep').length,
      ctx: lines.filter((l) => l === 'ctx').length,
    }
  }

  async function emittedCss() {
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

  async function build() {
    const { exitCode, cliOutput } = await next.build({ env })
    expect({ exitCode, cliOutput }).toMatchObject({ exitCode: 0 })
  }

  it('re-runs a loader whose dependencies changed while it was running', async () => {
    await reset()
    await fs.writeFile(path.join(syncDir(), 'active'), '')

    const racingBuild = build()
    let coordinationError: unknown
    try {
      // Both loaders have read their sidecar and wait before reporting it.
      await retry(
        async () => {
          await fs.access(path.join(syncDir(), 'read-dep'))
          await fs.access(path.join(syncDir(), 'read-ctx'))
        },
        60_000,
        100
      )
      for (const [name, file] of Object.entries(sidecars)) {
        await fs.writeFile(file(), `.${name}-edited { color: green; }\n`)
      }
    } catch (error) {
      coordinationError = error
    }
    // Never leave the build paused, even if waiting or editing failed.
    await fs.writeFile(path.join(syncDir(), 'edited'), '')
    if (coordinationError) {
      await racingBuild.catch(() => {})
      throw coordinationError
    }
    await racingBuild

    const runs = await loaderRuns()
    const racingCss = await emittedCss()

    // The cached result used by the next build must be up to date as well.
    await fs.rm(path.join(syncDir(), 'active'))
    await build()
    const warmCss = await emittedCss()

    const versions = (css: string) => ({
      dep: css.match(/\.dep-(initial|edited)/g),
      ctx: css.match(/\.ctx-(initial|edited)/g),
    })
    expect({
      // The loaders ran again in the same build and saw the edited files.
      reran: { dep: runs.dep > 1, ctx: runs.ctx > 1 },
      racingBuild: versions(racingCss),
      warmBuild: versions(warmCss),
    }).toEqual({
      reran: { dep: true, ctx: true },
      racingBuild: { dep: ['.dep-edited'], ctx: ['.ctx-edited'] },
      warmBuild: { dep: ['.dep-edited'], ctx: ['.ctx-edited'] },
    })
  })

  it('runs a loader with unchanged dependencies once and caches it', async () => {
    await reset()

    await build()
    expect(await loaderRuns()).toEqual({ dep: 1, ctx: 1 })
    let css = await emittedCss()
    expect(css).toContain('.dep-initial')
    expect(css).toContain('.ctx-initial')

    await build()
    expect(await loaderRuns()).toEqual({ dep: 0, ctx: 0 })
    css = await emittedCss()
    expect(css).toContain('.dep-initial')
    expect(css).toContain('.ctx-initial')
  })
})
