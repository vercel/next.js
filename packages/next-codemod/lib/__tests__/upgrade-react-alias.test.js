const { spawnSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { getInstalledReactVersion } = require('../../bin/upgrade')

const NEXT_CODEMOD_BIN = path.resolve(__dirname, '../../bin/next-codemod.js')

function setupProjectFixture(
  tmpDir,
  { dependencies, installedReactPkg, installedNextVersion = '15.5.1' }
) {
  fs.writeFileSync(
    path.join(tmpDir, 'package.json'),
    JSON.stringify(
      {
        name: 'test-app',
        version: '1.0.0',
        packageManager: 'npm@10.0.0',
        dependencies: {
          next: installedNextVersion,
          ...dependencies,
        },
      },
      null,
      2
    )
  )
  // Ensure getPkgManager() resolves to npm consistently.
  fs.writeFileSync(path.join(tmpDir, 'package-lock.json'), '{}')

  const nextDir = path.join(tmpDir, 'node_modules', 'next')
  fs.mkdirSync(nextDir, { recursive: true })
  fs.writeFileSync(
    path.join(nextDir, 'package.json'),
    JSON.stringify({ name: 'next', version: installedNextVersion })
  )

  if (installedReactPkg) {
    const reactDir = path.join(tmpDir, 'node_modules', 'react')
    fs.mkdirSync(reactDir, { recursive: true })
    fs.writeFileSync(
      path.join(reactDir, 'package.json'),
      JSON.stringify(installedReactPkg)
    )
    if (installedReactPkg.name === 'react') {
      const reactDomDir = path.join(tmpDir, 'node_modules', 'react-dom')
      fs.mkdirSync(reactDomDir, { recursive: true })
      fs.writeFileSync(
        path.join(reactDomDir, 'package.json'),
        JSON.stringify({
          name: 'react-dom',
          version: installedReactPkg.version,
        })
      )
    }
  }

  // Provide an offline npm shim so the CLI entry point runs deterministically
  // without hitting the public registry.
  const fakeBinDir = path.join(tmpDir, '.fake-bin')
  fs.mkdirSync(fakeBinDir, { recursive: true })
  const fakeNpmScript = path.join(fakeBinDir, 'npm-shim.js')
  fs.writeFileSync(
    fakeNpmScript,
    `
const args = process.argv.slice(2)
if (args.includes('view')) {
  if (args.includes('--field') && args.includes('version')) {
    process.stdout.write(JSON.stringify('15.5.2'))
  } else {
    process.stdout.write(
      JSON.stringify({
        version: '15.5.2',
        peerDependencies: {
          react: '^19.0.0',
          'react-dom': '^19.0.0',
        },
      })
    )
  }
  process.exit(0)
}
process.exit(0)
`
  )

  if (process.platform === 'win32') {
    fs.writeFileSync(
      path.join(fakeBinDir, 'npm.cmd'),
      `@echo off\r\n"${process.execPath}" "${fakeNpmScript}" %*\r\n`
    )
  } else {
    const fakeNpmBin = path.join(fakeBinDir, 'npm')
    fs.writeFileSync(
      fakeNpmBin,
      `#!/bin/sh\nexec "${process.execPath}" "${fakeNpmScript}" "$@"\n`
    )
    fs.chmodSync(fakeNpmBin, 0o755)
  }

  return fakeBinDir
}

function runUpgradeCli(tmpDir, fakeBinDir, extraArgs = []) {
  const env = {
    ...process.env,
    PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH || ''}`,
  }
  delete env.npm_config_user_agent

  return spawnSync(
    process.execPath,
    [NEXT_CODEMOD_BIN, 'upgrade', '15.5.2', '--yes', ...extraArgs],
    {
      cwd: tmpDir,
      encoding: 'utf8',
      env,
    }
  )
}

describe('getInstalledReactVersion', () => {
  let tmpDir

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'next-codemod-react-alias-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('throws a clear diagnostic when package.json aliases react to @preact/compat', () => {
    expect(() =>
      getInstalledReactVersion(tmpDir, {
        dependencies: {
          react: 'npm:@preact/compat@^17.1.1',
          'react-dom': 'npm:@preact/compat@^17.1.1',
        },
      })
    ).toThrow(
      /Detected npm alias "npm:@preact\/compat@\^17\.1\.1" for "react"[\s\S]*Next\.js requires React 19/
    )
  })

  it('throws a clear diagnostic when node_modules/react resolves to a non-react package', () => {
    const fakeReactDir = path.join(tmpDir, 'node_modules', 'react')
    fs.mkdirSync(fakeReactDir, { recursive: true })
    fs.writeFileSync(
      path.join(fakeReactDir, 'package.json'),
      JSON.stringify({ name: '@preact/compat', version: '17.1.1' })
    )

    expect(() => getInstalledReactVersion(tmpDir, {})).toThrow(
      /Resolved "react" to "@preact\/compat@17\.1\.1"[\s\S]*Next\.js requires React 19/
    )
  })

  it('allows an npm alias that installs official react', () => {
    const reactDir = path.join(tmpDir, 'node_modules', 'react')
    fs.mkdirSync(reactDir, { recursive: true })
    fs.writeFileSync(
      path.join(reactDir, 'package.json'),
      JSON.stringify({ name: 'react', version: '19.1.0' })
    )

    expect(
      getInstalledReactVersion(tmpDir, {
        dependencies: { react: 'npm:react@^19.1.0' },
      })
    ).toBe('19.1.0')
    expect(
      getInstalledReactVersion(tmpDir, {
        dependencies: { react: 'npm:^19.1.0' },
      })
    ).toBe('19.1.0')
    expect(
      getInstalledReactVersion(tmpDir, {
        dependencies: { react: 'npm:latest' },
      })
    ).toBe('19.1.0')
  })

  it('returns the installed React version for an official react package', () => {
    const reactDir = path.join(tmpDir, 'node_modules', 'react')
    fs.mkdirSync(reactDir, { recursive: true })
    fs.writeFileSync(
      path.join(reactDir, 'package.json'),
      JSON.stringify({ name: 'react', version: '19.1.0' })
    )

    expect(
      getInstalledReactVersion(tmpDir, {
        dependencies: { react: '^19.1.0' },
      })
    ).toBe('19.1.0')
  })

  describe('upgrade CLI entry point', () => {
    it('surfaces the npm alias diagnostic when upgrading a project aliasing react to @preact/compat', () => {
      const fakeBinDir = setupProjectFixture(tmpDir, {
        dependencies: {
          react: 'npm:@preact/compat@^17.1.1',
          'react-dom': 'npm:@preact/compat@^17.1.1',
        },
      })

      const result = runUpgradeCli(tmpDir, fakeBinDir)

      expect(result.status).toBe(1)
      expect(result.stderr).toMatch(
        /Detected npm alias "npm:@preact\/compat@\^17\.1\.1" for "react"[\s\S]*Next\.js requires React 19/
      )
    })

    it('surfaces the resolved package diagnostic when node_modules/react is @preact/compat', () => {
      const fakeBinDir = setupProjectFixture(tmpDir, {
        dependencies: {
          react: '^17.1.1',
        },
        installedReactPkg: { name: '@preact/compat', version: '17.1.1' },
      })

      const result = runUpgradeCli(tmpDir, fakeBinDir)

      expect(result.status).toBe(1)
      expect(result.stderr).toMatch(
        /Resolved "react" to "@preact\/compat@17\.1\.1"[\s\S]*Next\.js requires React 19/
      )
    })

    it('completes a patch upgrade when react uses an npm:react alias with --skip-react-upgrade', () => {
      const fakeBinDir = setupProjectFixture(tmpDir, {
        dependencies: {
          react: 'npm:react@^19.1.0',
          'react-dom': 'npm:react-dom@^19.1.0',
        },
        installedReactPkg: { name: 'react', version: '19.1.0' },
      })

      const result = runUpgradeCli(tmpDir, fakeBinDir, [
        '--skip-react-upgrade',
        '--skip-eslint-upgrade',
        '--skip-adoption',
      ])

      expect(result.status).toBe(0)
      expect(result.stdout).toContain('- React: v19.1.0')
      const updatedPkg = JSON.parse(
        fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8')
      )
      expect(updatedPkg.dependencies.react).toBe('npm:react@^19.1.0')
    })

    it('completes a patch upgrade when react uses Yarn version-only npm:^19.1.0 protocol with --skip-react-upgrade', () => {
      const fakeBinDir = setupProjectFixture(tmpDir, {
        dependencies: {
          react: 'npm:^19.1.0',
          'react-dom': 'npm:^19.1.0',
        },
        installedReactPkg: { name: 'react', version: '19.1.0' },
      })

      const result = runUpgradeCli(tmpDir, fakeBinDir, [
        '--skip-react-upgrade',
        '--skip-eslint-upgrade',
        '--skip-adoption',
      ])

      expect(result.status).toBe(0)
      expect(result.stdout).toContain('- React: v19.1.0')
      const updatedPkg = JSON.parse(
        fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8')
      )
      expect(updatedPkg.dependencies.react).toBe('npm:^19.1.0')
    })
  })
})
