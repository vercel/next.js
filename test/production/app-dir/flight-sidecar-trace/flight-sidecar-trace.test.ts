import fs from 'fs-extra'
import { readdir } from 'fs/promises'
import os from 'os'
import path from 'path'
import { ChildProcess } from 'child_process'
import { nextTestSetup } from 'e2e-utils'
import {
  fetchViaHTTP,
  findPort,
  initNextServerScript,
  killApp,
} from 'next-test-utils'

// The React Flight sidecar files in `next/dist/compiled/next-server`.
const FLIGHT_SIDECAR =
  /^flight-(?:turbopack|webpack)-(?:server|client)(?:-experimental)?\.runtime\.(?:dev|prod)\.js$/

async function listFiles(
  dir: string,
  include: (file: string) => boolean
): Promise<string[]> {
  const result: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      result.push(...(await listFiles(file, include)))
    } else if (include(file)) {
      result.push(file)
    }
  }
  return result
}

// The App Router runtime bundle loads the React Flight bindings from sidecar
// files next to it. `app-page/module.compiled.js`, compiled by the app's
// bundler, passes the runtime loaders for the active bundler's sidecars only.
// This verifies that file tracing includes exactly those, and that a
// self-hosted standalone server can render from the traced files alone. It
// reads build output and runs the standalone server, both of which are
// specific to self-hosting.
describe('flight-sidecar-trace', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  const bundler = process.env.IS_TURBOPACK_TEST ? 'turbopack' : 'webpack'
  let standaloneDir: string
  let server: ChildProcess | undefined
  let appPort: number

  beforeAll(async () => {
    const { exitCode } = await next.build()
    if (exitCode !== 0) {
      throw new Error(`Failed to build next: ${exitCode}`)
    }

    // Move the output out of the test directory so that modules can't be
    // resolved from the untraced `node_modules` of the test app.
    standaloneDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'next-flight-sidecar-trace-')
    )
    await fs.move(
      path.join(next.testDir, '.next/standalone'),
      path.join(standaloneDir, 'app'),
      { overwrite: true }
    )

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: 'production',
    }
    // The standalone server must select the bindings without this variable.
    delete env.TURBOPACK

    appPort = await findPort()
    server = await initNextServerScript(
      path.join(standaloneDir, 'app/server.js'),
      /- Local:/,
      { ...env, PORT: `${appPort}` },
      undefined,
      { cwd: path.join(standaloneDir, 'app') }
    )
  })

  afterAll(async () => {
    await killApp(server)
    if (standaloneDir) {
      await fs.remove(standaloneDir)
    }
  })

  it('traces only the stable production Flight sidecars of the active bundler', async () => {
    const distDir = path.join(next.testDir, '.next')
    // The app uses the stable React channel.
    const expected = [
      `flight-${bundler}-client.runtime.prod.js`,
      `flight-${bundler}-server.runtime.prod.js`,
    ]

    // Every trace of the build (routes, next-server and next-minimal-server)
    // and the standalone output, which is assembled from the traces. Entries
    // are `<where>: <sidecar file name>`.
    const found: string[] = []
    for (const traceFile of await listFiles(distDir, (file) =>
      file.endsWith('.nft.json')
    )) {
      const { files } = await fs.readJSON(traceFile)
      const where = path.relative(distDir, traceFile).replace(/\\/g, '/')
      for (const file of files as string[]) {
        const name = path.posix.basename(file.replace(/\\/g, '/'))
        if (FLIGHT_SIDECAR.test(name)) {
          found.push(`${where}: ${name}`)
        }
      }
    }
    for (const file of await listFiles(
      path.join(standaloneDir, 'app'),
      (file) => FLIGHT_SIDECAR.test(path.basename(file))
    )) {
      found.push(`standalone: ${path.basename(file)}`)
    }

    const name = (entry: string) => entry.slice(entry.lastIndexOf(' ') + 1)
    expect(found.filter((entry) => !expected.includes(name(entry)))).toEqual([])
    expect(
      [
        ...new Set(
          found.filter((entry) => entry.startsWith('standalone: ')).map(name)
        ),
      ].sort()
    ).toEqual(expected)
    expect(
      [
        ...new Set(
          found
            .filter((entry) =>
              entry.startsWith('server/app/page.js.nft.json: ')
            )
            .map(name)
        ),
      ].sort()
    ).toEqual(expected)
  })

  it('renders server and client components from the standalone output', async () => {
    const res = await fetchViaHTTP(appPort, '/')
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('server rendered')
    expect(html).toContain('client component rendered')
  })

  it('serves the RSC payload from the standalone output', async () => {
    const res = await fetchViaHTTP(appPort, '/', undefined, {
      headers: { RSC: '1' },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/x-component')
    expect(await res.text()).toContain('server rendered')
  })
})
