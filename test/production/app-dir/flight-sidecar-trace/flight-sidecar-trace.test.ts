import fs from 'fs-extra'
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

// The App Router runtime bundle loads the React Flight bindings for the active
// bundler from sidecar files next to it, through relative requires. This
// verifies that file tracing includes them and that a self-hosted standalone
// server can render from the traced files alone. It reads build output and
// runs the standalone server, both of which are specific to self-hosting.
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

  it('traces the Flight sidecars of the active bundler', async () => {
    const trace = await next.readJSON('.next/server/app/page.js.nft.json')
    const sidecars = trace.files
      .map((file: string) => path.posix.basename(file.replace(/\\/g, '/')))
      .filter((file: string) => file.startsWith('flight-'))

    for (const kind of ['server', 'client']) {
      expect(sidecars).toContainEqual(
        expect.stringMatching(
          new RegExp(
            `^flight-${bundler}-${kind}(-experimental)?\\.runtime\\.prod\\.js$`
          )
        )
      )
    }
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
