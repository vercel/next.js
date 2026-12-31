import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const repoRoot = path.join(__dirname, '../..')
const version = '16.6.0-canary.1'
const independentlyVersioned = ['@next-community/adapter-vercel']

type Outcome = {
  exitCode: number
  // Packages pnpm reports as published before exiting.
  published?: string[]
  stderr?: string
}

const stagedError = (name: string, v = version) =>
  `Error: ERR_PNPM_FAILED_TO_PUBLISH\n\n  × Failed to publish package ${name}@${v} (status 409\n  │ Conflict): {"success":false,"error":"Cannot publish over\n  │ previously staged version \\"${v}\\"."}\n`
const publishedError = (name: string) =>
  `Error: ERR_PNPM_FAILED_TO_PUBLISH\n\n  × Failed to publish package ${name}@${version} (status 403 Forbidden): {"success":false,"error":"You cannot publish over the previously published versions: ${version}."}\n`
const provenanceError =
  'Error: ERR_PNPM_PROVENANCE_SIGN\n\n  × failed to sign the provenance statement with sigstore: Rekor error: Rekor returned HTTP 500\n'

// A fake `pnpm` that plays back scripted outcomes for successive
// `publish --recursive` calls and records their arguments. Like the real
// pnpm, it only writes the publish summary when the publish succeeds.
const fakePnpm = `#!/usr/bin/env node
const fs = require('fs')
const path = require('path')
const args = process.argv.slice(2)
const dir = process.env.FAKE_PNPM_DIR
if (args.includes('list')) {
  const pkgs = ['env', 'mdx', 'next'].map((name) => {
    const pkgDir = path.join(dir, 'packages', name)
    const manifest = require(path.join(pkgDir, 'package.json'))
    return { name: manifest.name, version: manifest.version, path: pkgDir, private: false }
  })
  process.stdout.write(JSON.stringify(pkgs))
} else if (args.includes('--recursive')) {
  const callsFile = path.join(dir, 'calls.json')
  const calls = fs.existsSync(callsFile) ? JSON.parse(fs.readFileSync(callsFile, 'utf8')) : []
  calls.push(args)
  fs.writeFileSync(callsFile, JSON.stringify(calls))
  const outcomes = JSON.parse(fs.readFileSync(path.join(dir, 'outcomes.json'), 'utf8'))
  const outcome = outcomes[Math.min(calls.length, outcomes.length) - 1]
  const published = outcome.published || []
  for (const name of published) {
    process.stdout.write('✅ Published package ' + name + '@${version}\\n')
  }
  if (outcome.exitCode === 0) {
    fs.writeFileSync(
      path.join(dir, 'pnpm-publish-summary.json'),
      JSON.stringify({ publishedPackages: published.map((name) => ({ name, version: '${version}' })) })
    )
  }
  process.stderr.write(outcome.stderr || '')
  process.exitCode = outcome.exitCode
}
`

function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value))
}

function runPublishRelease(outcomes: Outcome[], setup?: (dir: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-release-'))
  try {
    return runPublishReleaseIn(dir, outcomes, setup)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function runPublishReleaseIn(
  dir: string,
  outcomes: Outcome[],
  setup?: (dir: string) => void
) {
  // The script reads the release version relative to its own location, so
  // run a copy of it inside the fixture.
  fs.mkdirSync(path.join(dir, 'scripts'))
  for (const file of ['publish-release.js', 'release-version.js']) {
    fs.copyFileSync(
      path.join(repoRoot, 'scripts', file),
      path.join(dir, 'scripts', file)
    )
  }
  fs.symlinkSync(
    path.join(repoRoot, 'node_modules'),
    path.join(dir, 'node_modules')
  )
  writeJson(path.join(dir, 'packages/next/package.json'), {
    name: 'next',
    version,
  })
  writeJson(path.join(dir, 'packages/env/package.json'), {
    name: '@next/env',
    version,
  })
  writeJson(path.join(dir, 'packages/mdx/package.json'), {
    name: '@next/mdx',
    version,
  })
  // No native binaries or wasm packages: those publishes are skipped.
  fs.mkdirSync(path.join(dir, 'crates/next-napi-bindings/npm'), {
    recursive: true,
  })
  setup?.(dir)
  writeJson(path.join(dir, 'outcomes.json'), outcomes)
  const binDir = path.join(dir, 'bin')
  fs.mkdirSync(binDir)
  fs.writeFileSync(path.join(binDir, 'pnpm'), fakePnpm, { mode: 0o755 })

  const result = spawnSync(
    process.execPath,
    [path.join(dir, 'scripts/publish-release.js')],
    {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
        FAKE_PNPM_DIR: dir,
        __NEXT_PUBLISH_RETRY_DELAY_MS: '0',
      },
      // The fake replays its last outcome forever, so a retry loop that
      // doesn't terminate would otherwise hang the test.
      timeout: 30_000,
    }
  )
  if (result.error) {
    throw result.error
  }
  const callsFile = path.join(dir, 'calls.json')
  const calls: string[][] = fs.existsSync(callsFile)
    ? JSON.parse(fs.readFileSync(callsFile, 'utf8'))
    : []
  const summaryFile = path.join(dir, 'pnpm-publish-summary.json')
  const summary: string[] = fs.existsSync(summaryFile)
    ? JSON.parse(fs.readFileSync(summaryFile, 'utf8'))
        .publishedPackages.map((pkg: { name: string }) => pkg.name)
        .sort()
    : []

  return {
    status: result.status,
    output: result.stdout + result.stderr,
    // The packages each `publish --recursive` call excluded.
    excluded: calls.map((args) =>
      args
        .filter((arg, i) => args[i - 1] === '--filter' && arg.startsWith('!'))
        .map((arg) => arg.slice(1))
    ),
    summary,
  }
}

// The fake pnpm is a Node script with a shebang, which Windows can't execute.
const describeUnix = process.platform === 'win32' ? describe.skip : describe

describeUnix('scripts/publish-release.js workspace publish', () => {
  it('skips a package npm reports as previously staged', () => {
    // A re-run: @next/env was published by an earlier attempt, @next/mdx
    // failed with a transient provenance error.
    const result = runPublishRelease([
      { exitCode: 1, published: ['@next/env'], stderr: provenanceError },
      { exitCode: 1, stderr: stagedError('@next/env') },
      { exitCode: 0, published: ['@next/mdx', 'next'] },
    ])

    expect(result.output).toContain(
      `Skipping @next/env@${version}: already published or staged`
    )
    expect(result.excluded).toEqual([
      [...independentlyVersioned],
      [...independentlyVersioned],
      [...independentlyVersioned, '@next/env'],
    ])
    expect(result.summary).toEqual(['@next/env', '@next/mdx', 'next'])
    expect(result.status).toBe(0)
  })

  it('skips a package npm reports as previously published', () => {
    const result = runPublishRelease([
      { exitCode: 1, stderr: publishedError('@next/env') },
      { exitCode: 0, published: ['@next/mdx', 'next'] },
    ])

    expect(result.excluded).toEqual([
      [...independentlyVersioned],
      [...independentlyVersioned, '@next/env'],
    ])
    expect(result.status).toBe(0)
  })

  it('fails after four attempts on other errors', () => {
    const result = runPublishRelease([{ exitCode: 1, stderr: provenanceError }])

    expect(result.excluded).toEqual([
      [...independentlyVersioned],
      [...independentlyVersioned],
      [...independentlyVersioned],
      [...independentlyVersioned],
    ])
    expect(result.status).toBe(1)
  })

  it('does not skip a package staged at a different version', () => {
    const result = runPublishRelease([
      { exitCode: 1, stderr: stagedError('@next/env', '16.6.0-canary.0') },
    ])

    expect(result.excluded).toEqual([
      [...independentlyVersioned],
      [...independentlyVersioned],
      [...independentlyVersioned],
      [...independentlyVersioned],
    ])
    expect(result.status).toBe(1)
  })

  it('does not loop when an excluded package keeps failing as staged', () => {
    const result = runPublishRelease([
      { exitCode: 1, stderr: stagedError('@next/env') },
    ])

    expect(result.excluded).toEqual([
      [...independentlyVersioned],
      [...independentlyVersioned, '@next/env'],
      [...independentlyVersioned, '@next/env'],
      [...independentlyVersioned, '@next/env'],
      [...independentlyVersioned, '@next/env'],
    ])
    expect(result.status).toBe(1)
  })

  it('copies Switchyard binaries into supported @next/swc-* packages with executable permissions', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-release-'))
    try {
      const result = runPublishReleaseIn(
        dir,
        [{ exitCode: 0, published: ['@next/env', '@next/mdx', 'next'] }],
        (fixtureDir) => {
          fs.mkdirSync(
            path.join(fixtureDir, 'packages/next/src/server/switchyard'),
            { recursive: true }
          )
          fs.copyFileSync(
            path.join(
              repoRoot,
              'packages/next/src/server/switchyard/targets.json'
            ),
            path.join(
              fixtureDir,
              'packages/next/src/server/switchyard/targets.json'
            )
          )
          fs.mkdirSync(path.join(fixtureDir, 'packages/next-swc/native'), {
            recursive: true,
          })
          fs.writeFileSync(
            path.join(
              fixtureDir,
              'packages/next-swc/native/next-swc.linux-x64-gnu.node'
            ),
            'swc'
          )
          fs.writeFileSync(
            path.join(
              fixtureDir,
              'packages/next-swc/native/next-swc.win32-x64-msvc.node'
            ),
            'swc'
          )
          // Simulate GitHub Actions artifact extraction stripping +x.
          fs.writeFileSync(
            path.join(
              fixtureDir,
              'packages/next-swc/native/switchyard-linux-amd64'
            ),
            'switchyard',
            { mode: 0o644 }
          )
          writeJson(
            path.join(
              fixtureDir,
              'crates/next-napi-bindings/npm/linux-x64-gnu/package.json'
            ),
            { name: '@next/swc-linux-x64-gnu', version: '0.0.0' }
          )
          writeJson(
            path.join(
              fixtureDir,
              'crates/next-napi-bindings/npm/win32-x64-msvc/package.json'
            ),
            { name: '@next/swc-win32-x64-msvc', version: '0.0.0' }
          )
        }
      )

      expect(result.status).toBe(0)
      const stagedBinary = path.join(
        dir,
        'crates/next-napi-bindings/npm/linux-x64-gnu/switchyard-linux-amd64'
      )
      expect(fs.readFileSync(stagedBinary, 'utf8')).toBe('switchyard')
      expect(fs.statSync(stagedBinary).mode & 0o777).toBe(0o755)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fails when a Switchyard binary is missing for a supported platform', () => {
    const result = runPublishRelease(
      [{ exitCode: 0, published: ['@next/env', '@next/mdx', 'next'] }],
      (fixtureDir) => {
        fs.mkdirSync(
          path.join(fixtureDir, 'packages/next/src/server/switchyard'),
          { recursive: true }
        )
        fs.copyFileSync(
          path.join(
            repoRoot,
            'packages/next/src/server/switchyard/targets.json'
          ),
          path.join(
            fixtureDir,
            'packages/next/src/server/switchyard/targets.json'
          )
        )
        fs.mkdirSync(path.join(fixtureDir, 'packages/next-swc/native'), {
          recursive: true,
        })
        fs.writeFileSync(
          path.join(
            fixtureDir,
            'packages/next-swc/native/next-swc.linux-x64-gnu.node'
          ),
          'swc'
        )
        writeJson(
          path.join(
            fixtureDir,
            'crates/next-napi-bindings/npm/linux-x64-gnu/package.json'
          ),
          { name: '@next/swc-linux-x64-gnu', version: '0.0.0' }
        )
      }
    )

    expect(result.status).toBe(1)
    expect(result.output).toContain('switchyard-linux-amd64')
  })
})
