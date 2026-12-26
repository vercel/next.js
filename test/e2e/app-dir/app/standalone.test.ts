import { nextTestSetup, isNextStart } from 'e2e-utils'
import fs from 'fs-extra'
import os from 'os'
import path from 'path'
import {
  findPort,
  initNextServerScript,
  killApp,
  fetchViaHTTP,
} from 'next-test-utils'

if (!isNextStart) {
  it('should skip for non-next start', () => {})
} else {
  describe('output: standalone with app dir', () => {
    const { next, skipped } = nextTestSetup({
      files: __dirname,
      skipStart: true,
      dependencies: {
        nanoid: '4.0.1',
      },
    })

    if (skipped) {
      return
    }

    beforeAll(async () => {
      await next.patchFile(
        'next.config.js',
        (await next.readFile('next.config.js')).replace('// output', 'output')
      )
      await next.start()
    })

    it('should exclude declaration files (.d.ts, .d.cts, .d.mts) from next-server.js.nft.json', async () => {
      const trace = (await fs.readJSON(
        path.join(next.testDir, '.next/next-server.js.nft.json')
      )) as { files: string[] }

      expect(
        trace.files.some((file) =>
          file.replace(/\\/g, '/').includes('/node_modules/sharp/')
        )
      ).toBe(true)

      const declarationFiles = trace.files.filter((file) =>
        /\.d\.[cm]?ts$/.test(file)
      )
      expect(declarationFiles).toEqual([])
    })

    it('should handle trace files correctly for route groups (nodejs only)', async () => {
      expect(next.cliOutput).not.toContain('Failed to copy traced files')
      for (const page of [
        '(newroot)/dashboard/another',
        '(newroot)/dashboard/project/[projectId]',
        '(rootonly)/dashboard/changelog',
      ]) {
        const pagePath = path.join(next.testDir, '.next/server/app', page)
        const standalonePagePath = path.join(
          next.testDir,
          '.next/standalone/.next/server/app',
          page
        )
        const traceFile = 'page.js.nft.json'

        const files = (await fs.readJSON(path.join(pagePath, traceFile)))
          .files as string[]

        expect(
          await fs.pathExists(path.join(standalonePagePath, traceFile))
        ).toBe(false)

        for (const file of files) {
          expect(await fs.pathExists(path.join(standalonePagePath, file))).toBe(
            true
          )
        }
      }
    })

    it('should work correctly with output standalone', async () => {
      const tmpFolder = path.join(os.tmpdir(), 'next-standalone-' + Date.now())
      await fs.move(path.join(next.testDir, '.next/standalone'), tmpFolder)
      let server: any

      try {
        const testServer = path.join(tmpFolder, 'server.js')
        const appPort = await findPort()
        server = await initNextServerScript(
          testServer,
          /- Local:/,
          {
            ...process.env,
            ...next.env,
            PORT: appPort.toString(),
          },
          undefined,
          {
            cwd: tmpFolder,
          }
        )

        for (const testPath of [
          '/',
          '/api/hello',
          '/blog/first',
          '/dashboard',
          '/dashboard/another',
          '/dashboard/changelog',
          '/dashboard/deployments/breakdown',
          '/dashboard/deployments/123',
          '/dashboard/hello',
          '/dashboard/project/123',
          '/catch-all/first',
        ]) {
          const res = await fetchViaHTTP(appPort, testPath)
          expect(res.status).toBe(200)
        }
      } finally {
        if (server) await killApp(server)
        await fs.remove(tmpFolder)
      }
    })
  })

  describe('output: standalone with runtime files matching .d.mts/.d.cts substrings', () => {
    const { next, skipped } = nextTestSetup({
      files: {
        'app/layout.js': `
          export default function RootLayout({ children }) {
            return (
              <html>
                <body>{children}</body>
              </html>
            )
          }
        `,
        'app/page.js': `
          export const dynamic = 'force-dynamic'
          export default function Page() {
            return <h1>ok</h1>
          }
        `,
        'cache-handler.js': `
          const handler = require('./cache.d.mts.js')
          const config = require('./settings.d.cts.json')
          if (!config.enabled) {
            throw new Error('missing cache settings')
          }
          module.exports = handler
        `,
        'cache.d.mts.js': `
          module.exports = class CacheHandler {
            async get() {
              return null
            }
            async set() {}
            async revalidateTag() {}
            resetRequestCache() {}
          }
        `,
        'settings.d.cts.json': JSON.stringify({ enabled: true }),
        'next.config.js': `
          module.exports = {
            output: 'standalone',
            cacheHandler: require.resolve('./cache-handler.js'),
            cacheMaxMemorySize: 0,
          }
        `,
      },
    })

    if (skipped) {
      return
    }

    it('preserves cache.d.mts.js and settings.d.cts.json while excluding declaration files', async () => {
      const trace = (await fs.readJSON(
        path.join(next.testDir, '.next/next-server.js.nft.json')
      )) as { files: string[] }

      const declarationFiles = trace.files.filter((file) =>
        /\.d\.[cm]?ts$/.test(file)
      )
      expect(declarationFiles).toEqual([])

      if (!process.env.IS_TURBOPACK_TEST) {
        expect(
          trace.files.some((file) =>
            file.replace(/\\/g, '/').endsWith('/cache.d.mts.js')
          )
        ).toBe(true)
        expect(
          trace.files.some((file) =>
            file.replace(/\\/g, '/').endsWith('/settings.d.cts.json')
          )
        ).toBe(true)
      }

      const standaloneDir = path.join(next.testDir, '.next/standalone')
      expect(
        await fs.pathExists(path.join(standaloneDir, 'cache.d.mts.js'))
      ).toBe(true)
      expect(
        await fs.pathExists(path.join(standaloneDir, 'settings.d.cts.json'))
      ).toBe(true)

      const tmpFolder = path.join(
        os.tmpdir(),
        'next-standalone-cache-dmts-' + Date.now()
      )
      await fs.move(standaloneDir, tmpFolder)
      let server: any

      try {
        const testServer = path.join(tmpFolder, 'server.js')
        const appPort = await findPort()
        server = await initNextServerScript(
          testServer,
          /- Local:/,
          {
            ...process.env,
            ...next.env,
            PORT: appPort.toString(),
          },
          undefined,
          {
            cwd: tmpFolder,
          }
        )

        const res = await fetchViaHTTP(appPort, '/')
        expect(res.status).toBe(200)
        expect(await res.text()).toContain('ok')
      } finally {
        if (server) await killApp(server)
        await fs.remove(tmpFolder)
      }
    })
  })
}
