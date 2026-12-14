import { spawn, type ChildProcess } from 'child_process'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import { fetchViaHTTP, findPort, retry } from 'next-test-utils'
import {
  SWITCHYARD_BINARY_ENV,
  SWITCHYARD_ENV,
} from 'next/dist/server/lib/switchyard-env'

const GO_ARCH: Record<string, string> = {
  x64: 'amd64',
  arm64: 'arm64',
}

describe('switchyard standalone', () => {
  const { next, skipped } = nextTestSetup({
    files: __dirname,
    nextConfig: {
      output: 'standalone',
    },
    skipStart: true,
    skipDeployment: true,
  })
  if (skipped) return

  let isolatedDir: string
  let standaloneDir: string
  const running = new Set<ChildProcess>()

  beforeAll(async () => {
    // When CI provides a locally built Switchyard binary via env, stage it in
    // `node_modules/next/dist/server/switchyard/` before building so the build
    // traces it into `.next/standalone` and we can launch standalone without
    // setting `__NEXT_EXPERIMENTAL_SWITCHYARD_BINARY`.
    const overrideBinary = process.env[SWITCHYARD_BINARY_ENV]
    const goArch = GO_ARCH[process.arch]
    if (
      overrideBinary &&
      goArch &&
      (process.platform === 'linux' || process.platform === 'darwin')
    ) {
      const stagedPath = path.join(
        next.testDir,
        'node_modules/next/dist/server/switchyard',
        `switchyard-${process.platform}-${goArch}`
      )
      await fs.mkdir(path.dirname(stagedPath), { recursive: true })
      await fs.copyFile(overrideBinary, stagedPath)
      await fs.chmod(stagedPath, 0o755)
    }

    const { exitCode, cliOutput } = await next.build()
    if (exitCode !== 0) {
      throw new Error(`next build failed:\n${cliOutput}`)
    }

    isolatedDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'switchyard-standalone-')
    )
    standaloneDir = path.join(isolatedDir, 'standalone')
    await fs.cp(path.join(next.testDir, '.next/standalone'), standaloneDir, {
      recursive: true,
      verbatimSymlinks: true,
    })
    await fs.cp(
      path.join(next.testDir, '.next/static'),
      path.join(standaloneDir, '.next/static'),
      { recursive: true }
    )
  })

  afterEach(() => {
    for (const child of running) {
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch {
        // Already gone.
      }
    }
    running.clear()
  })

  afterAll(async () => {
    if (isolatedDir) {
      await fs.rm(isolatedDir, { recursive: true, force: true })
    }
  })

  it('traces switchyard server modules without next-swc.*.node in standalone', async () => {
    const nft = JSON.parse(
      await fs.readFile(
        path.join(next.testDir, '.next/next-server.js.nft.json'),
        'utf8'
      )
    ) as { files: string[] }
    const normalized = nft.files.map((f) => f.replace(/\\/g, '/'))

    expect(
      normalized.some((f) => f.endsWith('/next/dist/server/lib/switchyard.js'))
    ).toBe(true)
    expect(
      normalized.some((f) =>
        f.endsWith('/next/dist/server/lib/switchyard-binary.js')
      )
    ).toBe(true)
    expect(
      normalized.some((f) => f.includes('/@next/swc-') && f.endsWith('.node'))
    ).toBe(false)
  })

  // @force-gate switchyardBinary
  it('runs standalone server.js behind Switchyard from an isolated directory', async () => {
    const port = await findPort()
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      HOSTNAME: '127.0.0.1',
      NEXT_TELEMETRY_DISABLED: '1',
      [SWITCHYARD_ENV]: undefined,
      [SWITCHYARD_BINARY_ENV]: undefined,
    }

    const child = spawn(
      process.execPath,
      [path.join(standaloneDir, 'server.js'), '--experimental-new-server'],
      {
        cwd: standaloneDir,
        env,
        stdio: 'pipe',
        detached: true,
      }
    )
    running.add(child)

    let output = ''
    child.stdout!.on('data', (chunk) => (output += chunk))
    child.stderr!.on('data', (chunk) => (output += chunk))

    await retry(async () => {
      if (child.exitCode !== null) {
        throw new Error(
          `standalone server exited with ${child.exitCode}:\n${output}`
        )
      }
      const res = await fetchViaHTTP(port, '/')
      expect(res.status).toBe(200)
    }, 30_000)
  })
})
