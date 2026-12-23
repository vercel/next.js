import { execFile, spawn } from 'child_process'
import { constants } from 'fs'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { promisify } from 'util'
import { FileRef, nextTestSetup } from 'e2e-utils'
import { fetchViaHTTP, findPort, killApp, retry } from 'next-test-utils'
import { getSwitchyardBinaryName } from 'next/dist/server/switchyard/bootstrap/binary'
import {
  SWITCHYARD_BINARY_ENV,
  SWITCHYARD_ENV,
} from 'next/dist/server/switchyard/bootstrap/env'

const execFileAsync = promisify(execFile)

// This suite needs the Go executable built by test-switchyard-prod.
// @force-gate switchyardBinary
describe('switchyard standalone', () => {
  const { next } = nextTestSetup({
    // Do not copy the sibling suites' config for their external rewrites.
    files: { app: new FileRef(path.join(__dirname, 'app')) },
    // Request a fresh install instead of copying links from NEXT_TEST_STARTER.
    packageJson: { private: true },
    nextConfig: {
      output: 'standalone',
      distDir: 'build-output',
      // There are no Go files, so standalone omits the route.go runtime.
      experimental: { goRoutes: true },
    },
    skipStart: true,
    skipDeployment: true,
  })

  for (const source of ['bundled', 'package'] as const) {
    it(`runs from an isolated standalone directory with the ${source} binary`, async () => {
      const { platform, arch } = process
      const name = getSwitchyardBinaryName(platform, arch)!
      const swcPlatform = `${platform}-${arch}${platform === 'linux' ? '-gnu' : ''}`
      const packageDir = path.join(next.testDir, 'node_modules', '@next')
      const bundledBinary = path.join(
        next.testDir,
        'node_modules/next/dist/server/switchyard',
        name
      )
      const installedBinary =
        source === 'bundled'
          ? bundledBinary
          : path.join(packageDir, `swc-${swcPlatform}`, name)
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
      const restore: Array<() => Promise<void>> = []
      try {
        const root = await fs.realpath(next.testDir)
        // Move existing files aside rather than writing through hard links.
        // Hide the bundled binary in the package case so it can't take priority.
        const files = new Set([bundledBinary, installedBinary, otherBinary])
        for (const file of files) {
          let dir = root
          const relative = path.relative(next.testDir, path.dirname(file))
          for (const part of relative.split(path.sep)) {
            dir = path.join(dir, part)
            await fs.mkdir(dir, { recursive: true })
            const resolved = await fs.realpath(dir)
            expect(resolved.startsWith(root + path.sep)).toBe(true)
          }
          const backup = path.join(root, `.original-${restore.length}`)
          try {
            await fs.rename(file, backup)
            restore.push(() => fs.rename(backup, file))
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
            restore.push(() => fs.rm(file, { force: true }))
          }
        }
        await fs.copyFile(process.env[SWITCHYARD_BINARY_ENV]!, installedBinary)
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
            expect.stringMatching(
              /\/next\/dist\/server\/switchyard\/bootstrap\/start\.js$/
            ),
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
        await Promise.all([
          ...restore.map((reset) => reset()),
          fs.rm(isolatedDir, { force: true, recursive: true }),
        ])
      }
    })
  }
})
