import { nextTestSetup } from 'e2e-utils'
import fs from 'fs/promises'
import path from 'path'

export function setupLoaderDependencies(files: string) {
  const { next } = nextTestSetup({
    files,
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

  return {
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
  }
}
