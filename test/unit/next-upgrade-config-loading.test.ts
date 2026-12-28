import { spawnSync } from 'child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

describe('next upgrade CLI config loading', () => {
  let rootDir: string
  let callerDir: string
  let appDir: string
  let nextBin: string
  let nextVersion: string
  let nextEnvPath: string

  beforeAll(() => {
    const nextPkgPath = require.resolve('next/package.json')
    const nextPkgDir = dirname(nextPkgPath)
    nextBin = join(nextPkgDir, 'dist', 'bin', 'next')
    nextVersion = require(nextPkgPath).version
    nextEnvPath = require.resolve('@next/env')
  })

  beforeEach(async () => {
    // Canonicalize the temp directory upfront so Windows 8.3 short paths
    // (e.g. RUNNER~1) and macOS /var symlinks match process.cwd() consistently.
    rootDir = await realpath(
      await mkdtemp(join(tmpdir(), 'next-upgrade-config-cli-'))
    )
    callerDir = join(rootDir, 'caller')
    appDir = join(rootDir, 'app')
    await mkdir(callerDir, { recursive: true })
    await mkdir(join(appDir, 'app'), { recursive: true })
    await mkdir(join(appDir, 'node_modules', 'next'), { recursive: true })
    await writeFile(
      join(appDir, 'node_modules', 'next', 'package.json'),
      JSON.stringify({ name: 'next', version: '16.4.0-canary.31' })
    )
    await writeFile(
      join(appDir, 'package.json'),
      JSON.stringify({
        name: 'upgrade-config-fixture',
        dependencies: {
          next: '16.4.0-canary.31',
          react: '19.0.0',
          'react-dom': '19.0.0',
        },
      })
    )
    await writeFile(join(appDir, 'package-lock.json'), '{}')
  })

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true })
  })

  function buildUserEnv(): NodeJS.ProcessEnv {
    const env: Record<string, string | undefined> = {
      ...process.env,
      NEXT_TELEMETRY_DISABLED: '1',
      __NEXT_UPGRADE_EXPECTED_CLI_VERSION: nextVersion,
    }
    delete env.NODE_ENV
    delete env.NEXT_RUNTIME
    return env as NodeJS.ProcessEnv
  }

  it('keeps cwd and NODE_ENV across async next.config awaits and preserves unset NODE_ENV in @next/env initialEnv', async () => {
    const configProbePath = join(rootDir, 'config-probe.json')
    const exitProbePath = join(rootDir, 'exit-probe.json')
    const preloadPath = join(rootDir, 'exit-probe.cjs')

    await writeFile(join(appDir, 'marker.txt'), 'ok')
    await writeFile(join(appDir, '.env.production'), 'FROM_DOTENV_PROD=kept\n')
    await writeFile(
      join(appDir, 'next.config.js'),
      `
const fs = require('fs')
module.exports = async () => {
  const before = {
    cwd: process.cwd(),
    nodeEnv: process.env.NODE_ENV,
    marker: fs.readFileSync('./marker.txt', 'utf8'),
  }
  await new Promise((resolve) => setTimeout(resolve, 25))
  const after = {
    cwd: process.cwd(),
    nodeEnv: process.env.NODE_ENV,
    marker: fs.readFileSync('./marker.txt', 'utf8'),
  }
  fs.writeFileSync(${JSON.stringify(configProbePath)}, JSON.stringify({ before, after }))
  return {
    distDir: '.custom-next',
    experimental: {
      agentUpgrade: 'security',
    },
  }
}
`
    )
    await writeFile(
      preloadPath,
      `
const fs = require('fs')
const nextEnv = require(${JSON.stringify(nextEnvPath)})
process.on('exit', () => {
  const beforeReset = process.env.NODE_ENV
  const dotenvBeforeReset = process.env.FROM_DOTENV_PROD
  nextEnv.resetEnv()
  fs.writeFileSync(
    ${JSON.stringify(exitProbePath)},
    JSON.stringify({
      cwd: process.cwd(),
      beforeReset,
      dotenvBeforeReset,
      afterReset: process.env.NODE_ENV,
      initialEnvNodeEnv: nextEnv.initialEnv?.NODE_ENV,
    })
  )
})
`
    )

    const result = spawnSync(
      process.execPath,
      ['-r', preloadPath, nextBin, 'upgrade', appDir, '--agent'],
      {
        cwd: callerDir,
        encoding: 'utf8',
        env: buildUserEnv(),
      }
    )

    const realAppDir = await realpath(appDir)
    const realCallerDir = await realpath(callerDir)

    const configProbe = JSON.parse(await readFile(configProbePath, 'utf8'))
    expect({
      ...configProbe.before,
      cwd: await realpath(configProbe.before.cwd),
    }).toEqual({
      cwd: realAppDir,
      nodeEnv: 'production',
      marker: 'ok',
    })
    expect({
      ...configProbe.after,
      cwd: await realpath(configProbe.after.cwd),
    }).toEqual({
      cwd: realAppDir,
      nodeEnv: 'production',
      marker: 'ok',
    })

    const combinedOutput = result.stdout + result.stderr
    expect(combinedOutput).not.toContain('Could not load Next.js config')
    expect(combinedOutput).toContain(
      'Security advisories target stable versions'
    )

    const exitProbe = JSON.parse(await readFile(exitProbePath, 'utf8'))
    expect({
      ...exitProbe,
      cwd: await realpath(exitProbe.cwd),
    }).toEqual({
      cwd: realCallerDir,
      beforeReset: undefined,
      dotenvBeforeReset: 'kept',
      afterReset: undefined,
      initialEnvNodeEnv: undefined,
    })
  })

  it('warns and falls back to defaults when a real next.config throws on missing runtime env vars', async () => {
    const exitProbePath = join(rootDir, 'exit-probe.json')
    const preloadPath = join(rootDir, 'exit-probe.cjs')

    await writeFile(
      join(appDir, 'next.config.js'),
      `
if (!process.env.NEXTAUTH_SECRET) {
  throw new Error('Please set NEXTAUTH_SECRET')
}
module.exports = {}
`
    )
    await writeFile(
      preloadPath,
      `
const fs = require('fs')
const nextEnv = require(${JSON.stringify(nextEnvPath)})
process.on('exit', () => {
  nextEnv.resetEnv()
  fs.writeFileSync(
    ${JSON.stringify(exitProbePath)},
    JSON.stringify({
      cwd: process.cwd(),
      afterReset: process.env.NODE_ENV,
    })
  )
})
`
    )

    const result = spawnSync(
      process.execPath,
      ['-r', preloadPath, nextBin, 'upgrade', appDir, '--agent=invalid-policy'],
      {
        cwd: callerDir,
        encoding: 'utf8',
        env: buildUserEnv(),
      }
    )

    const combinedOutput = result.stdout + result.stderr
    expect(combinedOutput).toContain(
      'Could not load Next.js config during upgrade preparation; continuing with default settings:'
    )
    expect(combinedOutput).toContain('Please set NEXTAUTH_SECRET')
    // Execution proceeded past config loading to policy validation instead of
    // aborting on the next.config.js exception.
    expect(combinedOutput).toContain(
      'Unsupported agent upgrade type "invalid-policy"'
    )

    const exitProbe = JSON.parse(await readFile(exitProbePath, 'utf8'))
    expect({
      ...exitProbe,
      cwd: await realpath(exitProbe.cwd),
    }).toEqual({
      cwd: await realpath(callerDir),
      afterReset: undefined,
    })
  })
})
