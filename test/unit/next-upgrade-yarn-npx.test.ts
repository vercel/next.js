import { spawnSync } from 'child_process'
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'fs/promises'
import { tmpdir } from 'os'
import { delimiter, dirname, join } from 'path'

const describeUnix = process.platform === 'win32' ? describe.skip : describe

// `bin/next upgrade` spawns the runner without `shell: true`, so Windows
// `.cmd` PATH shims cannot be executed directly by `child_process.spawn`.
describeUnix(
  'next upgrade CLI runner selection for Yarn Classic vs Yarn Berry',
  () => {
    let rootDir: string
    let callerDir: string
    let appDir: string
    let nextBin: string

    beforeAll(() => {
      const nextPkgDir = dirname(require.resolve('next/package.json'))
      nextBin = join(nextPkgDir, 'dist', 'bin', 'next')
    })

    beforeEach(async () => {
      rootDir = await mkdtemp(join(tmpdir(), 'next-upgrade-yarn-cli-'))
      callerDir = join(rootDir, 'caller')
      appDir = join(rootDir, 'app')
      await mkdir(callerDir, { recursive: true })
      await mkdir(appDir, { recursive: true })
      await writeFile(
        join(appDir, 'package.json'),
        JSON.stringify({
          name: 'yarn-upgrade-fixture',
          dependencies: {
            next: '15.5.0',
            react: '19.0.0',
            'react-dom': '19.0.0',
          },
        })
      )
      await writeFile(join(appDir, 'yarn.lock'), '')
    })

    afterEach(async () => {
      await rm(rootDir, { recursive: true, force: true })
    })

    async function createFakeBinaries(yarnVersion: string) {
      const fakeBinDir = join(rootDir, '.fake-bin')
      const logPath = join(rootDir, 'invocations.jsonl')
      await mkdir(fakeBinDir, { recursive: true })

      const fakeYarnScript = join(fakeBinDir, 'yarn-shim.cjs')
      await writeFile(
        fakeYarnScript,
        `
const fs = require('fs')
const args = process.argv.slice(2)
fs.appendFileSync(
  ${JSON.stringify(logPath)},
  JSON.stringify({ bin: 'yarn', cwd: process.cwd(), args }) + '\\n'
)
if (args[0] === '--version') {
  process.stdout.write(${JSON.stringify(yarnVersion + '\n')})
  process.exit(0)
}
// Reproduce Yarn Classic 1.x behavior: \`yarn dlx --help\` prints generic help
// and exits 0, while \`yarn --quiet dlx ...\` fails with Command not found.
if (args[0] === 'dlx' && args[1] === '--help') {
  process.stdout.write('Usage: yarn [command] [flags]\\n')
  process.exit(0)
}
if (${JSON.stringify(yarnVersion)}.startsWith('1.') && args.includes('dlx')) {
  process.stderr.write('error Command "@next/codemod@canary" not found.\\n')
  process.exit(1)
}
process.exit(0)
`
      )

      const fakeNpxScript = join(fakeBinDir, 'npx-shim.cjs')
      await writeFile(
        fakeNpxScript,
        `
const fs = require('fs')
const args = process.argv.slice(2)
fs.appendFileSync(
  ${JSON.stringify(logPath)},
  JSON.stringify({ bin: 'npx', cwd: process.cwd(), args }) + '\\n'
)
process.exit(0)
`
      )

      for (const [name, script] of [
        ['yarn', fakeYarnScript],
        ['npx', fakeNpxScript],
      ]) {
        const binPath = join(fakeBinDir, name)
        await writeFile(
          binPath,
          `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`
        )
        await chmod(binPath, 0o755)
      }

      return { fakeBinDir, logPath }
    }

    function runNextUpgrade(fakeBinDir: string) {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${fakeBinDir}${delimiter}${process.env.PATH || ''}`,
        NEXT_TELEMETRY_DISABLED: '1',
      }
      delete env.npm_config_user_agent

      return spawnSync(
        process.execPath,
        [nextBin, 'upgrade', appDir, '--revision', '16.0.0'],
        {
          cwd: callerDir,
          encoding: 'utf8',
          env,
        }
      )
    }

    async function readInvocations(logPath: string) {
      const raw = await readFile(logPath, 'utf8')
      return raw
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as { bin: string; cwd: string; args: string[] }
        )
    }

    it('falls back to npx --yes instead of yarn --quiet dlx on Yarn Classic 1.x', async () => {
      const { fakeBinDir, logPath } = await createFakeBinaries('1.22.22')
      const result = runNextUpgrade(fakeBinDir)

      expect(result.status).toBe(0)
      const invocations = await readInvocations(logPath)
      const realAppDir = await realpath(appDir)

      expect(
        invocations.some(
          (entry) =>
            entry.bin === 'yarn' &&
            entry.args[0] === '--version' &&
            entry.cwd === realAppDir
        )
      ).toBe(true)
      expect(
        invocations.some(
          (entry) => entry.bin === 'yarn' && entry.args.includes('dlx')
        )
      ).toBe(false)
      expect(invocations).toContainEqual({
        bin: 'npx',
        cwd: realAppDir,
        args: ['--yes', '@next/codemod@canary', 'upgrade', '16.0.0'],
      })
    })

    it('uses yarn --quiet dlx on Yarn Berry 2+', async () => {
      const { fakeBinDir, logPath } = await createFakeBinaries('4.5.0')
      const result = runNextUpgrade(fakeBinDir)

      expect(result.status).toBe(0)
      const invocations = await readInvocations(logPath)
      const realAppDir = await realpath(appDir)

      expect(invocations).toContainEqual({
        bin: 'yarn',
        cwd: realAppDir,
        args: ['--quiet', 'dlx', '@next/codemod@canary', 'upgrade', '16.0.0'],
      })
      expect(invocations.some((entry) => entry.bin === 'npx')).toBe(false)
    })
  }
)
