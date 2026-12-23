import { retry } from 'next-test-utils'
import fs from 'fs/promises'
import path from 'path'
import { resetMtimes } from '../../lib/reset-mtimes'
import { setupLoaderDependencies } from '../loader-dependency-helpers'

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
  const {
    next,
    reset,
    build,
    sidecars,
    past,
    syncDir,
    sharedSidecar,
    writeSharedPage,
    deleteGoneSidecar,
    loaderRuns,
    sharedLoaderRuns,
    emittedCss,
    versions,
  } = setupLoaderDependencies(__dirname)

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
})
