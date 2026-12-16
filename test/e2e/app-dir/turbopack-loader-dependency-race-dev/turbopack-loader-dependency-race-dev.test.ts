import { nextTestSetup } from 'e2e-utils'
import { retry, waitFor } from 'next-test-utils'
import fs from 'fs/promises'
import path from 'path'

// A webpack loader reports the files it read only after it finished. With a
// restored filesystem cache in `next dev`, a file that changes in between must
// still make the loader run again, even when the tracking of that file was
// restored from the cache and the file is already watched through another
// consumer.
//
// This restarts `next dev` against a mutated local fixture, so it can't run in
// deploy mode.
// @force-gate !deploy
// @force-gate turbopack
// @force-gate dev
describe('turbopack-loader-dependency-race-dev', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    env: {
      // Persist even tiny snapshots, and soon after the last change.
      TURBO_ENGINE_IGNORE_DIRTY: '1',
      TURBO_ENGINE_SNAPSHOT_IDLE_TIMEOUT_MILLIS: '1000',
      TURBO_ENGINE_SNAPSHOT_MIN_ACTIVE_TIME_MILLIS: '0',
    },
  })

  const syncDir = () => `${next.testDir}.sync`
  const sharedJson = () => path.join(next.testDir, 'app', 'shared.json')
  const sharedPage = () => path.join(next.testDir, 'app', 'shared', 'page.tsx')

  afterAll(async () => {
    await fs.rm(syncDir(), { recursive: true, force: true })
  })

  async function loaderRuns() {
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

  /** The versions of `shared.json` in the CSS served for `/shared`. */
  async function servedVersions() {
    const html = await next.render('/shared')
    let css = ''
    for (const [, href] of html.matchAll(/href="([^"]+\.css[^"]*)"/g)) {
      css += await (await next.fetch(href)).text()
    }
    return css.match(/\.shared-(initial|edited)/g)
  }

  async function stop() {
    // Give the filesystem cache time to persist.
    await waitFor(3000)
    await next.stop()
  }

  it('re-runs a loader whose dependency changed while it was running', async () => {
    await fs.rm(syncDir(), { recursive: true, force: true })
    await fs.mkdir(syncDir(), { recursive: true })

    // The first session tracks `shared.json` for `early`.
    await next.start()
    expect(await servedVersions()).toEqual(['.shared-initial'])
    expect((await loaderRuns()).early).toBe(1)
    await stop()

    // In the next session, `shared.json` is already watched (through `/watch`)
    // when `late`, a new loader execution, reads it.
    await fs.writeFile(
      sharedPage(),
      (await fs.readFile(sharedPage(), 'utf8')).replace(
        "'../early.css'",
        "'../late.css'"
      )
    )
    await fs.writeFile(path.join(syncDir(), 'active-late'), '')
    await next.start()
    expect(await next.render('/watch')).toContain('.shared-initial')

    const racingRequest = next.render('/shared')
    let coordinationError: unknown
    try {
      await retry(
        async () => {
          await fs.access(path.join(syncDir(), 'read-late'))
        },
        60_000,
        100
      )
      await fs.writeFile(
        sharedJson(),
        '{ "css": ".shared-edited { color: green; }" }\n'
      )
      // Wait until Turbopack has seen the change, before `late` reports
      // `shared.json`.
      await retry(
        async () => {
          expect(await next.render('/watch')).toContain('.shared-edited')
        },
        30_000,
        200
      )
    } catch (error) {
      coordinationError = error
    }
    // Never leave the loader paused.
    await fs.writeFile(path.join(syncDir(), 'edited-late'), '')
    if (coordinationError) {
      await racingRequest.catch(() => {})
      throw coordinationError
    }
    await racingRequest
    await fs.rm(path.join(syncDir(), 'active-late'))

    // `late` ran again and saw the edited file.
    await retry(async () => {
      expect(await servedVersions()).toEqual(['.shared-edited'])
    })
    expect((await loaderRuns()).late).toBeGreaterThan(1)
    await stop()

    // The cached result used by the next session must be up to date as well.
    await next.start()
    expect(await servedVersions()).toEqual(['.shared-edited'])
    expect((await loaderRuns()).late).toBe(0)
    await next.stop()
  }, 300_000)
})
