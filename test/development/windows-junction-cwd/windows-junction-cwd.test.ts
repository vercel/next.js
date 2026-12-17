import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { mkdtemp, rmdir, symlink, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { nextTestSetup } from 'e2e-utils'
import {
  findPort,
  killApp,
  runNextCommandDev,
  shouldUseTurbopack,
} from 'next-test-utils'

const describeWindowsTurbopack =
  process.platform === 'win32' && shouldUseTurbopack()
    ? describe
    : describe.skip

describeWindowsTurbopack('next dev through a junction on another drive', () => {
  const { next } = nextTestSetup({
    skipStart: true,
    files: {
      'app/layout.js': `export default function Layout({ children }) {
        return <html><body>{children}</body></html>
      }`,
      'app/page.js': `export default function Page() {
        return <h1>Cross-drive junction</h1>
      }`,
    },
  })

  it('serves a page from the linked working directory', async () => {
    const appDir = realpathSync(next.testDir)
    const drive = Array.from(
      'ZYXWVUTSRQPONMLKJIHGFED',
      (letter) => `${letter}:`
    ).find((candidate) => !existsSync(`${candidate}\\`))
    if (!drive) throw new Error('No free drive letter for the junction fixture')

    // A substituted drive makes the test independent of the runner's disks.
    const mountDir = await mkdtemp(join(tmpdir(), 'next-junction-cwd-'))
    try {
      execFileSync('subst.exe', [drive, mountDir])
      try {
        const cwd = join(`${drive}\\`, 'app')
        await symlink(appDir, cwd, 'junction')
        try {
          expect(parse(cwd).root).not.toEqual(parse(realpathSync(cwd)).root)
          const port = await findPort()
          const server = await runNextCommandDev(
            [
              'dev',
              '--turbopack',
              '--hostname',
              '127.0.0.1',
              '--port',
              String(port),
            ],
            undefined,
            {
              cwd,
              nextBin: require.resolve('next/dist/bin/next', {
                paths: [appDir],
              }),
            }
          )
          try {
            const response = await fetch(`http://127.0.0.1:${port}/`)
            expect(response.status).toBe(200)
            expect(await response.text()).toContain('Cross-drive junction')
          } finally {
            await killApp(server)
          }
        } finally {
          await unlink(cwd)
        }
      } finally {
        execFileSync('subst.exe', [drive, '/D'])
      }
    } finally {
      await rmdir(mountDir)
    }
  })
})
