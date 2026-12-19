import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import {
  listDistDir as listDistDirIn,
  RETAINED_DIST_DIR_ENTRIES,
} from '../../clean-distdir.util'

// With deferred entries, Turbopack writes the output of the non-deferred and
// the deferred entries in separate phases, before the final emit of all
// output. `experimental.clearAfterBuild` removes everything the final emit
// doesn't write, so it must keep the output written by the earlier phases.
// Webpack builds ignore the option and clean the distDir upfront.
describe('clean-distdir-deferred-entries', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  /** Lists all files (and empty directories) in the distDir, except retained entries and the generated `types` directory. */
  function listDistDir() {
    return listDistDirIn(path.join(next.testDir, '.next'), [
      ...RETAINED_DIST_DIR_ENTRIES,
      'types',
    ])
  }

  /** How often `onBeforeDeferredEntries` was called, i.e. how often the deferred entries were built in a separate phase. */
  async function getDeferredCallbackCount() {
    const log = await next.readFile('.deferred-callback-log')
    return log.split('\n').filter(Boolean).length
  }

  async function expectAllRoutesToWork() {
    await next.start({ skipBuild: true })
    try {
      expect(await next.render('/')).toContain('hello from app')
      expect(await next.render('/deferred')).toContain('hello from deferred')
      const res = await next.fetch('/deferred-route')
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('hello from deferred route')
      expect(await next.render('/legacy')).toContain('hello from pages')
    } finally {
      await next.stop()
    }
  }

  it('should keep the output of all write phases and remove stale output when rebuilding', async () => {
    expect((await next.build()).exitCode).toBe(0)
    expect(await getDeferredCallbackCount()).toBe(1)
    const cleanBuildOutput = listDistDir()
    // Output of non-deferred and deferred App Router entries, and of the
    // Pages Router (the server bundle of a static page is removed after
    // prerendering it)
    expect(cleanBuildOutput).toContain('server/app/page.js')
    expect(cleanBuildOutput).toContain('server/app/deferred/page.js')
    expect(cleanBuildOutput).toContain('server/app/deferred-route/route.js')
    expect(cleanBuildOutput).toContain('server/pages/legacy.html')
    await expectAllRoutesToWork()

    // Leftovers of a previous build that this build does not produce,
    // including in the output directories of deferred entries
    await next.patchFile('.next/stale-file.json', '{}')
    await next.patchFile('.next/server/app/stale/page.js', 'stale')
    await next.patchFile('.next/server/app/deferred/stale.js', 'stale')
    await next.patchFile('.next/server/app/deferred-route/stale.js', 'stale')
    await next.patchFile('.next/static/stale-build-id/stale.js', 'stale')

    expect((await next.build()).exitCode).toBe(0)
    expect(await getDeferredCallbackCount()).toBe(2)
    // Exactly the files a clean build produces: stale files are gone, and the
    // output of the earlier write phases is kept.
    expect(listDistDir()).toEqual(cleanBuildOutput)
    await expectAllRoutesToWork()
  })
})
