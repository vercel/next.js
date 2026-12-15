import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import fs from 'fs/promises'
import path from 'path'
import { resetMtimes } from '../../lib/reset-mtimes'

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
    gone: () => path.join(next.testDir, 'gone', 'sidecar.txt'),
  }
  // Make it look like the files were last edited long ago.
  const past = () => new Date(Date.now() - 24 * 60 * 60 * 1000)
  const sharedSidecar = () => path.join(next.testDir, 'app', 'shared.txt')
  const sharedPage = () => path.join(next.testDir, 'app', 'shared', 'page.tsx')

  async function writeSharedPage(css: 'early' | 'late' | null) {
    await fs.writeFile(
      sharedPage(),
      `${css ? `import '../${css}.css'\n` : ''}` +
        `export default function Page() {\n` +
        `  return <p className="early-root late-root">shared</p>\n` +
        `}\n`
    )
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
      await fs.utimes(file(), past(), past())
    }
    await fs.writeFile(sharedSidecar(), '.shared-initial { color: blue; }\n')
    await fs.utimes(sharedSidecar(), past(), past())
    await writeSharedPage(null)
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

  async function sharedLoaderRuns() {
    const log = await fs
      .readFile(path.join(syncDir(), 'runs.log'), 'utf8')
      .catch(() => '')
    await fs.rm(path.join(syncDir(), 'runs.log'), { force: true })
    const lines = log.split('\n').filter(Boolean)
    return {
      early: lines.filter((l) => l === 'early').length,
      late: lines.filter((l) => l === 'late').length,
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
      gone: css.match(/\.gone-(initial|edited|missing)/g),
      shared: css.match(/\.shared-(initial|edited)/g),
    }
  }

  async function build() {
    const { exitCode, cliOutput } = await next.build({ env })
    expect({ exitCode, cliOutput }).toMatchObject({ exitCode: 0 })
  }

  // Each test runs several builds, which takes longer than the default timeout
  // on slow machines, so the tests pass their own timeouts.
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
        shared: null,
      },
      warmBuild: {
        dep: ['.dep-edited'],
        ctx: ['.ctx-edited'],
        gone: ['.gone-missing'],
        shared: null,
      },
    })
  }, 180_000)

  it('re-runs a new loader whose previously tracked dependency changed while it was running', async () => {
    await reset()

    // The first build tracks `shared.txt` for `early`.
    await writeSharedPage('early')
    await build()
    expect(await sharedLoaderRuns()).toEqual({ early: 1, late: 0 })

    // Then `early` isn't used anymore. After this build, nothing that is still
    // in use depends on `shared.txt`.
    await writeSharedPage(null)
    await build()
    expect(await sharedLoaderRuns()).toEqual({ early: 0, late: 0 })

    // So in the next build, nothing that is still in use reads `shared.txt`
    // before `late` (a new loader execution) does. The build cache from the
    // previous builds is retained.
    await writeSharedPage('late')
    await fs.writeFile(path.join(syncDir(), 'active-late'), '')
    const racingBuild = build()
    let coordinationError: unknown
    try {
      await retry(
        async () => {
          await fs.access(path.join(syncDir(), 'read-late'))
        },
        60_000,
        100
      )
      await fs.writeFile(sharedSidecar(), '.shared-edited { color: green; }\n')
    } catch (error) {
      coordinationError = error
    }
    // Never leave the build paused.
    await fs.writeFile(path.join(syncDir(), 'edited-late'), '')
    if (coordinationError) {
      await racingBuild.catch(() => {})
      throw coordinationError
    }
    await racingBuild
    const runs = await sharedLoaderRuns()
    const racingCss = await emittedCss()

    await fs.rm(path.join(syncDir(), 'active-late'))
    await build()
    const warmCss = await emittedCss()

    expect({
      reran: runs.late > 1,
      racingBuild: versions(racingCss).shared,
      warmBuild: versions(warmCss).shared,
    }).toEqual({
      reran: true,
      racingBuild: ['.shared-edited'],
      warmBuild: ['.shared-edited'],
    })
  }, 240_000)

  it('picks up changed dependencies in a fresh clone', async () => {
    await reset()
    await deleteGoneSidecar()
    await fs.utimes(path.dirname(sidecars.gone()), past(), past())

    await build()
    expect(await loaderRuns()).toEqual({ dep: 1, ctx: 1, gone: 1 })
    expect(versions(await emittedCss())).toMatchObject({
      dep: ['.dep-initial'],
      ctx: ['.ctx-initial'],
      gone: ['.gone-missing'],
    })

    // Like a fresh clone of a newer commit: new content, and every file has a
    // new mtime.
    await fs.writeFile(sidecars.dep(), '.dep-edited { color: green; }\n')
    await fs.writeFile(sidecars.ctx(), '.ctx-edited { color: green; }\n')
    await fs.writeFile(sidecars.gone(), '.gone-initial { color: blue; }\n')
    await resetMtimes(next.testDir)

    await build()
    const runs = await loaderRuns()
    expect({
      ran: { dep: runs.dep > 0, ctx: runs.ctx > 0, gone: runs.gone > 0 },
      css: versions(await emittedCss()),
    }).toEqual({
      ran: { dep: true, ctx: true, gone: true },
      css: {
        dep: ['.dep-edited'],
        ctx: ['.ctx-edited'],
        gone: ['.gone-initial'],
        shared: null,
      },
    })
  }, 180_000)

  it('picks up changed dependencies whose mtimes stayed the same', async () => {
    await reset()
    // Tools like `cp -p`, `tar` or `rsync -t` restore the original mtime, so a
    // file's content can change while its mtime stays the same.
    const mtime = past()
    const keepMtimes = async () => {
      for (const file of Object.values(sidecars)) {
        await fs.utimes(file(), mtime, mtime)
      }
      await fs.utimes(path.dirname(sidecars.gone()), mtime, mtime)
    }
    await keepMtimes()

    await build()
    expect(await loaderRuns()).toEqual({ dep: 1, ctx: 1, gone: 1 })

    await fs.writeFile(sidecars.dep(), '.dep-edited { color: green; }\n')
    await fs.writeFile(sidecars.ctx(), '.ctx-edited { color: green; }\n')
    await fs.writeFile(sidecars.gone(), '.gone-edited { color: green; }\n')
    await keepMtimes()

    await build()
    const runs = await loaderRuns()
    expect({
      ran: { dep: runs.dep > 0, ctx: runs.ctx > 0, gone: runs.gone > 0 },
      css: versions(await emittedCss()),
    }).toEqual({
      ran: { dep: true, ctx: true, gone: true },
      css: {
        dep: ['.dep-edited'],
        ctx: ['.ctx-edited'],
        gone: ['.gone-edited'],
        shared: null,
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
      shared: null,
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

    // A warm build doesn't run any loader, even in a fresh clone.
    await resetMtimes(next.testDir)
    await build()
    expect(await loaderRuns()).toEqual({ dep: 0, ctx: 0, gone: 0 })
    expect(await emittedCss()).toBe(coldCss)
  }, 180_000)

  it('does not re-run a loader when only the mtimes of its dependencies changed', async () => {
    await reset()

    await build()
    expect(await loaderRuns()).toEqual({ dep: 1, ctx: 1, gone: 1 })
    const coldCss = await emittedCss()

    // Like a fresh clone: same content, new mtimes. Once from a little while
    // ago, once from right now.
    await resetMtimes(next.testDir)
    await build()
    expect(await loaderRuns()).toEqual({ dep: 0, ctx: 0, gone: 0 })
    expect(await emittedCss()).toBe(coldCss)

    await resetMtimes(next.testDir, new Date())
    await build()
    expect(await loaderRuns()).toEqual({ dep: 0, ctx: 0, gone: 0 })
    expect(await emittedCss()).toBe(coldCss)
  }, 240_000)
})
