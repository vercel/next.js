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
  // Each test runs two builds, which takes longer than the default timeout on
  // slow machines.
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
    gone: () => path.join(next.testDir, 'app', 'gone', 'sidecar.txt'),
  }
  // Make it look like the files were last edited long ago.
  const past = () => new Date(Date.now() - 24 * 60 * 60 * 1000)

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
      await fs.utimes(file(), past(), past())
    }
    // Creating or deleting a file changes the mtime of its directory.
    await fs.utimes(path.dirname(sidecars.gone()), past(), past())
  }

  async function deleteGoneSidecar() {
    await fs.rm(sidecars.gone())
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
      gone: lines.filter((l) => l === 'gone').length,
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

  function versions(css: string) {
    return {
      dep: css.match(/\.dep-(initial|edited)/g),
      ctx: css.match(/\.ctx-(initial|edited)/g),
      gone: css.match(/\.gone-(initial|missing)/g),
    }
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
      // Each loader has read its sidecar and waits before reporting it. Handle
      // them one at a time, in the order they get there, since the loader pool
      // might only run one of them at a time.
      const pending = new Set<keyof typeof sidecars>(['dep', 'ctx', 'gone'])
      while (pending.size > 0) {
        const name = await retry(
          async () => {
            for (const candidate of pending) {
              const read = await fs
                .access(path.join(syncDir(), `read-${candidate}`))
                .then(() => true)
                .catch(() => false)
              if (read) return candidate
            }
            throw new Error(
              `Expected the loaders for ${[...pending].join(', ')} to pause after reading their sidecar`
            )
          },
          60_000,
          100
        )
        if (name === 'gone') {
          await deleteGoneSidecar()
        } else {
          await fs.writeFile(
            sidecars[name](),
            `.${name}-edited { color: green; }\n`
          )
        }
        await fs.writeFile(path.join(syncDir(), `edited-${name}`), '')
        pending.delete(name)
      }
    } catch (error) {
      coordinationError = error
    }
    if (coordinationError) {
      // Never leave the build paused.
      for (const name of Object.keys(sidecars)) {
        await fs.writeFile(path.join(syncDir(), `edited-${name}`), '')
      }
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

    expect({
      // The loaders ran again in the same build and saw the edited (or
      // deleted) files.
      reran: {
        dep: runs.dep > 1,
        ctx: runs.ctx > 1,
        gone: runs.gone > 1,
      },
      racingBuild: versions(racingCss),
      warmBuild: versions(warmCss),
    }).toEqual({
      reran: { dep: true, ctx: true, gone: true },
      racingBuild: {
        dep: ['.dep-edited'],
        ctx: ['.ctx-edited'],
        gone: ['.gone-missing'],
      },
      warmBuild: {
        dep: ['.dep-edited'],
        ctx: ['.ctx-edited'],
        gone: ['.gone-missing'],
      },
    })
  }, 180_000)

  it('runs a loader with unchanged dependencies once and caches it', async () => {
    await reset()

    await build()
    expect(await loaderRuns()).toEqual({ dep: 1, ctx: 1, gone: 1 })
    const coldCss = await emittedCss()
    expect(versions(coldCss)).toEqual({
      dep: ['.dep-initial'],
      ctx: ['.ctx-initial'],
      gone: ['.gone-initial'],
    })

    // A warm build doesn't run any loader.
    await build()
    expect(await loaderRuns()).toEqual({ dep: 0, ctx: 0, gone: 0 })
    expect(await emittedCss()).toBe(coldCss)
  }, 180_000)

  it('runs a loader with a missing dependency once and caches it', async () => {
    await reset()
    await deleteGoneSidecar()
    await fs.utimes(path.dirname(sidecars.gone()), past(), past())

    await build()
    expect(await loaderRuns()).toEqual({ dep: 1, ctx: 1, gone: 1 })
    const coldCss = await emittedCss()
    expect(versions(coldCss).gone).toEqual(['.gone-missing'])

    // A warm build doesn't run any loader.
    await build()
    expect(await loaderRuns()).toEqual({ dep: 0, ctx: 0, gone: 0 })
    expect(await emittedCss()).toBe(coldCss)
  }, 180_000)

  it('does not re-run a loader when only the mtimes of its dependencies changed', async () => {
    await reset()

    await build()
    expect(await loaderRuns()).toEqual({ dep: 1, ctx: 1, gone: 1 })
    const coldCss = await emittedCss()

    // Like a fresh clone: same content, new mtimes.
    const now = new Date()
    for (const file of Object.values(sidecars)) {
      await fs.utimes(file(), now, now)
    }
    await fs.utimes(path.dirname(sidecars.gone()), now, now)

    await build()
    expect(await loaderRuns()).toEqual({ dep: 0, ctx: 0, gone: 0 })
    expect(await emittedCss()).toBe(coldCss)
  }, 180_000)
})
