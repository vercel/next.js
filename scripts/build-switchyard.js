#!/usr/bin/env node
// @ts-check

const { execFile } = require('node:child_process')
const fs = require('node:fs/promises')
const path = require('node:path')
const { promisify } = require('node:util')

const execFileAsync = promisify(execFile)

/**
 * Cross-compiles the Switchyard Go server for every target in
 * `packages/next/src/server/switchyard/targets.json` into `outDir`
 * (defaults to `packages/next-swc/native`).
 *
 * Uses only Node built-ins so CI can run it without `pnpm install`.
 */
async function main() {
  const repoRoot = path.resolve(__dirname, '..')
  const switchyardDir = path.join(
    repoRoot,
    'packages/next/src/server/switchyard'
  )
  const outDir = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.join(repoRoot, 'packages/next-swc/native')

  /**
   * @type {{
   *   binaryName: string
   *   goArch: Record<string, string>
   *   targets: Array<{ os: string; arch: string }>
   * }}
   */
  const targets = JSON.parse(
    await fs.readFile(path.join(switchyardDir, 'targets.json'), 'utf8')
  )
  const goMod = await fs.readFile(path.join(switchyardDir, 'go.mod'), 'utf8')
  const goModMatch = /^go (\d+)\.(\d+)/m.exec(goMod)
  if (!goModMatch) {
    throw new Error(
      `Could not parse Go version from ${path.join(switchyardDir, 'go.mod')}`
    )
  }
  const minMajor = Number(goModMatch[1])
  const minMinor = Number(goModMatch[2])

  const go = process.env.TURBOPACK_GO || 'go'
  let goVersionStdout = ''
  try {
    const res = await execFileAsync(go, ['env', 'GOVERSION'])
    goVersionStdout = res.stdout
  } catch (error) {
    throw new Error(
      `Building Switchyard needs Go ${minMajor}.${minMinor}+ (packages/next/src/server/switchyard/go.mod), which wasn't found (tried "${go}"; set TURBOPACK_GO to pick another).`,
      { cause: error }
    )
  }

  const versionMatch = /^go(\d+)\.(\d+)/.exec(goVersionStdout.trim())
  const major = versionMatch ? Number(versionMatch[1]) : 0
  const minor = versionMatch ? Number(versionMatch[2]) : 0
  if (major < minMajor || (major === minMajor && minor < minMinor)) {
    throw new Error(
      `Building Switchyard needs Go ${minMajor}.${minMinor}+ (packages/next/src/server/switchyard/go.mod), found "${goVersionStdout.trim()}".`
    )
  }

  require('../packages/next/src/server/switchyard/contracts/generate.cjs')(
    true,
    true
  )
  await fs.mkdir(outDir, { recursive: true })

  for (const target of targets.targets) {
    const binaryName = targets.binaryName
      .replace('{os}', target.os)
      .replace('{arch}', target.arch)
    const outPath = path.join(outDir, binaryName)
    await execFileAsync(
      go,
      [
        'build',
        '-trimpath',
        '-buildvcs=false',
        '-ldflags=-s -w',
        '-o',
        outPath,
        './bootstrap',
      ],
      {
        cwd: switchyardDir,
        env: {
          ...process.env,
          CGO_ENABLED: '0',
          GOOS: target.os,
          GOARCH: target.arch,
          GOTOOLCHAIN: 'local',
        },
      }
    )
    const stat = await fs.stat(outPath)
    const sizeMb = (stat.size / (1024 * 1024)).toFixed(1)
    console.log(`Built ${binaryName} (${sizeMb} MB)`)
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
