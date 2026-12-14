import { execFile, spawn } from 'child_process'
import { constants } from 'fs'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { promisify } from 'util'
import { FileRef, nextTestSetup } from 'e2e-utils'
import { fetchViaHTTP, findPort, killApp, retry } from 'next-test-utils'
import { getSwitchyardBinaryName } from 'next/dist/server/lib/switchyard-binary'
import {
  SWITCHYARD_BINARY_ENV,
  SWITCHYARD_ENV,
} from 'next/dist/server/lib/switchyard-env'

const execFileAsync = promisify(execFile)

// This suite needs the Go executable built by test-switchyard-prod.
// @force-gate switchyardBinary
describe('switchyard standalone', () => {
  const { next } = nextTestSetup({
    // Do not copy the sibling suites' config for their external rewrites.
    files: { app: new FileRef(path.join(__dirname, 'app')) },
    nextConfig: { output: 'standalone', distDir: 'build-output' },
    skipStart: true,
    skipDeployment: true,
  })

  for (const source of ['bundled', 'package'] as const) {
    it(`runs from an isolated standalone directory with the ${source} binary`, async () => {
      const { platform, arch } = process
      const name = getSwitchyardBinaryName(platform, arch)!
      const swcPlatform = `${platform}-${arch}${platform === 'linux' ? '-gnu' : ''}`
      const packageDir = path.join(next.testDir, 'node_modules', '@next')
      const installedBinary = path.join(
        source === 'bundled'
          ? path.join(next.testDir, 'node_modules/next/dist/server/switchyard')
          : path.join(packageDir, `swc-${swcPlatform}`),
        name
      )
      // Simulate a workspace with an extra platform package installed.
      const otherBinary = path.join(
        packageDir,
        platform === 'linux'
          ? 'swc-darwin-arm64/switchyard-darwin-arm64'
          : 'swc-linux-x64-gnu/switchyard-linux-amd64'
      )
      const isolatedDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'switchyard-standalone-')
      )
      try {
        await fs.mkdir(path.dirname(installedBinary), { recursive: true })
        await fs.copyFile(process.env[SWITCHYARD_BINARY_ENV]!, installedBinary)
        await fs.mkdir(path.dirname(otherBinary), { recursive: true })
        await fs.writeFile(otherBinary, 'not the build platform')

        const { exitCode, cliOutput } = await next.build()
        if (exitCode !== 0) throw new Error(`next build failed:\n${cliOutput}`)

        const trace = await next.readJSON(
          'build-output/next-server.js.nft.json'
        )
        expect(trace.files).toEqual(
          expect.arrayContaining([
            `switchyard/${name}`,
            expect.stringMatching(/\/next\/dist\/server\/lib\/switchyard\.js$/),
          ])
        )
        expect(trace.files).not.toContainEqual(
          expect.stringMatching(/@next\/swc-[^/]+\/(switchyard-|next-swc\.)/)
        )
        if (trace.fileHashes) {
          expect(trace.fileHashes).toHaveLength(trace.files.length)
        }

        await fs.cp(
          path.join(next.testDir, 'build-output/standalone'),
          isolatedDir,
          {
            recursive: true,
            verbatimSymlinks: true,
          }
        )
        const stagedBinary = path.join(
          isolatedDir,
          'build-output',
          'switchyard',
          name
        )
        await fs.access(stagedBinary, constants.X_OK)

        const port = await findPort()
        const child = spawn(
          process.execPath,
          [path.join(isolatedDir, 'server.js'), '--experimental-new-server'],
          {
            cwd: isolatedDir,
            env: {
              ...process.env,
              NODE_ENV: 'production',
              NODE_PATH: undefined,
              PORT: String(port),
              HOSTNAME: '127.0.0.1',
              [SWITCHYARD_ENV]: undefined,
              [SWITCHYARD_BINARY_ENV]: undefined,
            },
            stdio: 'pipe',
          }
        )
        let output = ''
        child.stdout.on('data', (chunk) => (output += chunk))
        child.stderr.on('data', (chunk) => (output += chunk))
        try {
          await retry(async () => {
            if (child.exitCode !== null) {
              throw new Error(
                `standalone server exited with ${child.exitCode}:\n${output}`
              )
            }
            const res = await fetchViaHTTP(`http://127.0.0.1:${port}`, '/')
            expect(res.status).toBe(200)
            expect(await res.text()).toContain('hello world')
          })
          // A successful response alone could come from plain Node. Confirm
          // the copied executable was launched as the public-facing child.
          const { stdout } = await execFileAsync('ps', [
            '-A',
            '-o',
            'ppid=',
            '-o',
            'args=',
          ])
          expect(stdout.split('\n').map((line) => line.trim())).toContainEqual(
            expect.stringMatching(
              new RegExp(
                `^${child.pid}\\s+.*${name} --listen 127\\.0\\.0\\.1:${port} `
              )
            )
          )
        } finally {
          await killApp(child, 'SIGTERM')
        }
      } finally {
        await fs.rm(installedBinary, { force: true })
        await fs.rm(otherBinary, { force: true })
        await fs.rm(isolatedDir, { force: true, recursive: true })
      }
    })
  }
})
