import { nextTestSetup, isNextStart } from 'e2e-utils'
import { findPort, initNextServerScript, killApp } from 'next-test-utils'
import fs from 'fs-extra'
import os from 'os'
import path from 'path'
import type { ChildProcess } from 'child_process'

// `external-head` is a server external package that renders a `<title>` with
// `next/head`. Loaded unbundled, its `next/head` reaches the Pages runtime
// through Next.js' require hook (`server/require-hook.ts`), which loads
// `route-modules/pages/module.compiled.js` from `dist`, where
// `process.env.TURBOPACK` is not inlined but read from the environment. The
// bundled route modules pass the inlined value instead.
//
// A `next/head` child only reaches the HTML when its `HeadManagerContext` is
// the exact object the renderer provides, so the title shows whether the
// unbundled require selected the same Pages runtime instance as the app's
// bundled code, whichever of them loads first.
//
// The servers are started without `TURBOPACK`. In a Turbopack build the
// Turbopack runtime sets it when it loads, before any route module or
// instrumentation runs; a webpack server leaves it unset.
const EXTERNAL_TITLE = /<title[^>]*>external-head-title<\/title>/

function serverEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra }
  delete env.TURBOPACK
  // Test runner switches that `next()` would otherwise read as the bundler
  // choice of a custom server.
  delete env.IS_TURBOPACK_TEST
  delete env.IS_WEBPACK_TEST
  return env
}

async function startScript(
  script: string,
  cwd: string,
  readyPattern: RegExp,
  extraEnv: Record<string, string> = {}
): Promise<{ server: ChildProcess; port: number }> {
  const port = await findPort()
  const server = await initNextServerScript(
    script,
    readyPattern,
    serverEnv({ ...extraEnv, PORT: String(port), HOSTNAME: 'localhost' }),
    undefined,
    { cwd }
  )
  return { server, port }
}

async function fetchText(port: number, pathname: string) {
  const res = await fetch(`http://localhost:${port}${pathname}`)
  return { status: res.status, text: await res.text() }
}

;(isNextStart ? describe : describe.skip)(
  'build-bundler-runtime-selection',
  () => {
    describe('next start', () => {
      const { next } = nextTestSetup({
        files: __dirname,
        skipStart: true,
      })

      beforeAll(async () => {
        const { exitCode } = await next.build()
        if (exitCode !== 0) {
          throw new Error(`Failed to build next: ${exitCode}`)
        }
      })

      afterEach(async () => {
        await next.stop()
      })

      it('selects the build bundler when a Pages page loads first', async () => {
        await next.start({ skipBuild: true, env: { TURBOPACK: '' } })
        expect(await next.render('/')).toMatch(EXTERNAL_TITLE)
      })

      it('selects the build bundler when an App Router route loads the external package first', async () => {
        await next.start({ skipBuild: true, env: { TURBOPACK: '' } })
        const route = await next.fetch('/route-first')
        expect(await route.text()).toBe('function')
        expect(await next.render('/')).toMatch(EXTERNAL_TITLE)
      })

      it('selects the build bundler when instrumentation loads the external package first', async () => {
        await next.start({
          skipBuild: true,
          env: { TURBOPACK: '', LOAD_EXTERNAL_HEAD_IN_INSTRUMENTATION: '1' },
        })
        const html = await next.render('/')
        expect(next.cliOutput).toContain('instrumentation loaded external-head')
        expect(html).toMatch(EXTERNAL_TITLE)
      })

      describe('programmatic next({ dev: false })', () => {
        let server: ChildProcess | undefined

        afterEach(async () => {
          if (server) await killApp(server)
          server = undefined
        })

        it('selects the build bundler when an App Router route loads first', async () => {
          const started = await startScript(
            path.join(next.testDir, 'custom-server.js'),
            next.testDir,
            /custom server ready/,
            {
              CUSTOM_SERVER_BUNDLER: process.env.IS_TURBOPACK_TEST
                ? 'turbopack'
                : 'webpack',
            }
          )
          server = started.server
          expect((await fetchText(started.port, '/route-first')).text).toBe(
            'function'
          )
          expect((await fetchText(started.port, '/')).text).toMatch(
            EXTERNAL_TITLE
          )
        })
      })

      describe('moved standalone server.js', () => {
        let server: ChildProcess | undefined
        let tmpDir: string | undefined

        afterEach(async () => {
          if (server) await killApp(server)
          server = undefined
          if (tmpDir && !process.env.NEXT_TEST_SKIP_CLEANUP) {
            await fs.remove(tmpDir)
          }
        })

        it('selects the build bundler when an App Router route loads first', async () => {
          tmpDir = await fs.mkdtemp(
            path.join(os.tmpdir(), 'next-build-bundler-')
          )
          const appDir = path.join(tmpDir, 'app')
          await fs.copy(path.join(next.testDir, '.next/standalone'), appDir)
          await fs.copy(
            path.join(next.testDir, '.next/static'),
            path.join(appDir, '.next/static')
          )
          const started = await startScript(
            path.join(appDir, 'server.js'),
            appDir,
            /- Local:/
          )
          server = started.server
          expect((await fetchText(started.port, '/route-first')).text).toBe(
            'function'
          )
          expect((await fetchText(started.port, '/')).text).toMatch(
            EXTERNAL_TITLE
          )
        })
      })
    })
  }
)
