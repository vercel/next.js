import fs from 'fs/promises'
import path from 'path'
import { resetMtimes } from '../../lib/reset-mtimes'
import { setupLoaderDependencies } from '../loader-dependency-helpers'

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
    deleteGoneSidecar,
    loaderRuns,
    emittedCss,
    versions,
  } = setupLoaderDependencies(__dirname)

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
