const { spawnSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')
const {
  findYarnWorkspaceRoot,
  writeOverridesField,
} = require('../../bin/upgrade')

const NEXT_CODEMOD_BIN = path.resolve(__dirname, '../../bin/next-codemod.js')

function createFakeBinaries(baseDir) {
  const fakeBinDir = path.join(baseDir, '.fake-bin')
  fs.mkdirSync(fakeBinDir, { recursive: true })

  const fakeNpmScript = path.join(fakeBinDir, 'npm-shim.js')
  fs.writeFileSync(
    fakeNpmScript,
    `
const args = process.argv.slice(2)
if (args.includes('view')) {
  const queryArg = args[args.indexOf('view') + 1] || ''
  if (args.includes('--field') && args.includes('version')) {
    if (queryArg.startsWith('next@')) {
      process.stdout.write(JSON.stringify('15.5.2'))
    } else if (queryArg.startsWith('react@')) {
      process.stdout.write(JSON.stringify('19.1.0'))
    } else if (queryArg.startsWith('@types/react@')) {
      process.stdout.write(JSON.stringify('19.1.2'))
    } else if (queryArg.startsWith('@types/react-dom@')) {
      process.stdout.write(JSON.stringify('19.1.2'))
    } else {
      process.stdout.write(JSON.stringify('19.1.0'))
    }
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

  const fakeYarnScript = path.join(fakeBinDir, 'yarn-shim.js')
  fs.writeFileSync(
    fakeYarnScript,
    `
const fs = require('fs')
const path = require('path')
const logFile = process.env.FAKE_YARN_LOG
if (logFile) {
  fs.appendFileSync(logFile, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + '\\n')
}
process.exit(0)
`
  )

  for (const [name, script] of [
    ['npm', fakeNpmScript],
    ['yarn', fakeYarnScript],
  ]) {
    if (process.platform === 'win32') {
      fs.writeFileSync(
        path.join(fakeBinDir, `${name}.cmd`),
        `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
      )
    } else {
      const binPath = path.join(fakeBinDir, name)
      fs.writeFileSync(
        binPath,
        `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`
      )
      fs.chmodSync(binPath, 0o755)
    }
  }

  return fakeBinDir
}

function writeInstalledPackages(nodeModulesDir) {
  for (const [pkgName, version] of [
    ['next', '15.5.1'],
    ['react', '19.0.0'],
    ['react-dom', '19.0.0'],
  ]) {
    const dir = path.join(nodeModulesDir, pkgName)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: pkgName, version })
    )
  }
}

function runUpgradeCli(appDir, fakeBinDir, yarnLogPath) {
  const env = {
    ...process.env,
    PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH || ''}`,
    FAKE_YARN_LOG: yarnLogPath,
  }
  delete env.npm_config_user_agent

  return spawnSync(
    process.execPath,
    [
      NEXT_CODEMOD_BIN,
      'upgrade',
      '15.5.2',
      '--yes',
      '--skip-eslint-upgrade',
      '--skip-adoption',
    ],
    {
      cwd: appDir,
      encoding: 'utf8',
      env,
    }
  )
}

describe('writeOverridesField (Yarn workspaces)', () => {
  let tmpDir

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'next-codemod-yarn-resolutions-')
    )
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('writes resolutions to the Yarn workspace root package.json instead of a child workspace', () => {
    const rootPkgPath = path.join(tmpDir, 'package.json')
    const appDir = path.join(tmpDir, 'apps', 'web')
    fs.mkdirSync(appDir, { recursive: true })
    fs.writeFileSync(
      rootPkgPath,
      JSON.stringify(
        {
          name: 'monorepo-root',
          private: true,
          workspaces: ['apps/*', 'packages/*'],
          resolutions: { existing: '1.0.0' },
        },
        null,
        2
      ) + '\n'
    )

    const childPackageJson = { name: '@monorepo/web' }
    writeOverridesField(
      childPackageJson,
      'yarn',
      { '@types/react': '19.1.0', '@types/react-dom': '19.1.0' },
      appDir
    )

    expect(findYarnWorkspaceRoot(appDir)).toBe(rootPkgPath)
    expect(childPackageJson.resolutions).toBeUndefined()

    const updatedRoot = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'))
    expect(updatedRoot.resolutions).toEqual({
      existing: '1.0.0',
      '@types/react': '19.1.0',
      '@types/react-dom': '19.1.0',
    })
  })

  it('supports object-form Yarn workspaces.packages', () => {
    const rootPkgPath = path.join(tmpDir, 'package.json')
    const appDir = path.join(tmpDir, 'apps', 'web')
    fs.mkdirSync(appDir, { recursive: true })
    fs.writeFileSync(
      rootPkgPath,
      JSON.stringify({
        name: 'monorepo-root',
        private: true,
        workspaces: { packages: ['apps/*'] },
      })
    )

    const childPackageJson = { name: '@monorepo/web' }
    writeOverridesField(
      childPackageJson,
      'yarn',
      { '@types/react': '19.1.0' },
      appDir
    )

    expect(childPackageJson.resolutions).toBeUndefined()
    const updatedRoot = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'))
    expect(updatedRoot.resolutions).toEqual({ '@types/react': '19.1.0' })
  })

  it('respects standalone yarn.lock boundaries and non-matching ancestor workspaces', () => {
    const rootPkgPath = path.join(tmpDir, 'package.json')
    const standaloneDir = path.join(tmpDir, 'examples', 'standalone')
    fs.mkdirSync(standaloneDir, { recursive: true })
    fs.writeFileSync(
      rootPkgPath,
      JSON.stringify({
        name: 'unrelated-parent',
        private: true,
        workspaces: ['packages/*'],
        resolutions: { parentOnly: '1.0.0' },
      })
    )
    fs.writeFileSync(path.join(standaloneDir, 'yarn.lock'), '')

    const standalonePkg = {
      name: 'standalone-example',
      resolutions: { '@types/react': '18.2.0' },
    }
    writeOverridesField(
      standalonePkg,
      'yarn',
      { '@types/react': '19.1.0' },
      standaloneDir
    )

    expect(findYarnWorkspaceRoot(standaloneDir)).toBeNull()
    expect(standalonePkg.resolutions).toEqual({ '@types/react': '19.1.0' })
    const parentPkg = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'))
    expect(parentPkg.resolutions).toEqual({ parentOnly: '1.0.0' })
  })

  it('does not match an ancestor workspace root whose globs exclude the app directory', () => {
    const rootPkgPath = path.join(tmpDir, 'package.json')
    const excludedDir = path.join(tmpDir, 'apps', 'excluded')
    fs.mkdirSync(excludedDir, { recursive: true })
    fs.writeFileSync(
      rootPkgPath,
      JSON.stringify({
        name: 'monorepo-root',
        private: true,
        workspaces: ['apps/*', '!apps/excluded'],
      })
    )

    expect(findYarnWorkspaceRoot(excludedDir)).toBeNull()
  })

  it('supports literal workspace declarations without directory expansion', () => {
    const rootPkgPath = path.join(tmpDir, 'package.json')
    const appDir = path.join(tmpDir, 'apps', 'web')
    fs.mkdirSync(path.join(appDir, 'src'), { recursive: true })
    fs.writeFileSync(path.join(tmpDir, 'yarn.lock'), '')
    fs.writeFileSync(
      rootPkgPath,
      JSON.stringify({
        name: 'monorepo-root',
        private: true,
        workspaces: ['apps/web'],
        resolutions: { '@types/react': '18.2.0' },
      })
    )

    expect(findYarnWorkspaceRoot(appDir)).toBe(rootPkgPath)

    const childPackageJson = { name: '@monorepo/web' }
    writeOverridesField(
      childPackageJson,
      'yarn',
      { '@types/react': '19.1.0' },
      appDir
    )

    expect(childPackageJson.resolutions).toBeUndefined()
    const updatedRoot = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'))
    expect(updatedRoot.resolutions).toEqual({ '@types/react': '19.1.0' })

    fs.writeFileSync(
      rootPkgPath,
      JSON.stringify({
        name: 'monorepo-root',
        private: true,
        workspaces: ['./apps/web/'],
      })
    )
    expect(findYarnWorkspaceRoot(appDir)).toBe(rootPkgPath)
  })

  it('supports character-class and wildcard-brace workspace globs', () => {
    const rootPkgPath = path.join(tmpDir, 'package.json')
    const appDir = path.join(tmpDir, 'apps', 'app')
    fs.mkdirSync(appDir, { recursive: true })
    fs.writeFileSync(
      rootPkgPath,
      JSON.stringify({
        name: 'monorepo-root',
        private: true,
        workspaces: ['apps/[ab]*'],
      })
    )
    expect(findYarnWorkspaceRoot(appDir)).toBe(rootPkgPath)

    fs.writeFileSync(
      rootPkgPath,
      JSON.stringify({
        name: 'monorepo-root',
        private: true,
        workspaces: ['{apps/*,packages/*}'],
      })
    )
    expect(findYarnWorkspaceRoot(appDir)).toBe(rootPkgPath)
  })

  it('resolves nested workspaces to the top-level Yarn project root instead of an intermediate manifest', () => {
    const rootPkgPath = path.join(tmpDir, 'package.json')
    const groupDir = path.join(tmpDir, 'packages', 'group')
    const groupPkgPath = path.join(groupDir, 'package.json')
    const webDir = path.join(groupDir, 'apps', 'web')
    fs.mkdirSync(webDir, { recursive: true })

    fs.writeFileSync(path.join(tmpDir, 'yarn.lock'), '')
    fs.writeFileSync(
      rootPkgPath,
      JSON.stringify({
        name: 'monorepo-root',
        private: true,
        workspaces: ['packages/*'],
        resolutions: { '@types/react': '18.2.0' },
      })
    )
    fs.writeFileSync(
      groupPkgPath,
      JSON.stringify({
        name: '@monorepo/group',
        private: true,
        workspaces: ['apps/*'],
      })
    )

    expect(findYarnWorkspaceRoot(webDir)).toBe(rootPkgPath)

    const webPkg = { name: '@monorepo/web' }
    writeOverridesField(webPkg, 'yarn', { '@types/react': '19.1.0' }, webDir)

    const updatedRoot = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'))
    const updatedGroup = JSON.parse(fs.readFileSync(groupPkgPath, 'utf8'))
    expect(updatedRoot.resolutions).toEqual({ '@types/react': '19.1.0' })
    expect(updatedGroup.resolutions).toBeUndefined()
    expect(webPkg.resolutions).toBeUndefined()
  })

  it('writes resolutions to the app package.json when not inside a Yarn workspace', () => {
    const appDir = path.join(tmpDir, 'standalone-app')
    fs.mkdirSync(appDir, { recursive: true })

    const appPackageJson = { name: 'standalone-app' }
    writeOverridesField(
      appPackageJson,
      'yarn',
      { '@types/react': '19.1.0' },
      appDir
    )

    expect(findYarnWorkspaceRoot(appDir)).toBeNull()
    expect(appPackageJson.resolutions).toEqual({ '@types/react': '19.1.0' })
  })

  describe('upgrade CLI entry point', () => {
    it('writes Yarn resolutions to the workspace root package.json when upgrading a child workspace', () => {
      const fakeBinDir = createFakeBinaries(tmpDir)
      const yarnLogPath = path.join(tmpDir, 'yarn.log')
      const repoDir = path.join(tmpDir, 'repo')
      const appDir = path.join(repoDir, 'apps', 'web')
      fs.mkdirSync(appDir, { recursive: true })

      const rootPkgPath = path.join(repoDir, 'package.json')
      fs.writeFileSync(
        rootPkgPath,
        JSON.stringify(
          {
            name: 'monorepo-root',
            private: true,
            workspaces: ['apps/*'],
            resolutions: { existing: '1.0.0' },
          },
          null,
          2
        ) + '\n'
      )
      fs.writeFileSync(path.join(repoDir, 'yarn.lock'), '')

      const appPkgPath = path.join(appDir, 'package.json')
      fs.writeFileSync(
        appPkgPath,
        JSON.stringify(
          {
            name: '@monorepo/web',
            dependencies: {
              next: '15.5.1',
              react: '19.0.0',
              'react-dom': '19.0.0',
            },
            devDependencies: {
              '@types/react': '19.0.0',
              '@types/react-dom': '19.0.0',
            },
          },
          null,
          2
        ) + '\n'
      )
      writeInstalledPackages(path.join(repoDir, 'node_modules'))

      const result = runUpgradeCli(appDir, fakeBinDir, yarnLogPath)

      expect(result.status).toBe(0)
      const updatedRoot = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'))
      const updatedApp = JSON.parse(fs.readFileSync(appPkgPath, 'utf8'))
      expect(updatedRoot.resolutions).toEqual({
        existing: '1.0.0',
        '@types/react': '19.1.2',
        '@types/react-dom': '19.1.2',
      })
      expect(updatedApp.resolutions).toBeUndefined()
      expect(updatedApp.dependencies.next).toBe('15.5.2')
      expect(fs.readFileSync(yarnLogPath, 'utf8')).toContain('"install"')
    })

    it('updates root resolutions when upgrading a child workspace declared with a literal path', () => {
      const fakeBinDir = createFakeBinaries(tmpDir)
      const yarnLogPath = path.join(tmpDir, 'yarn.log')
      const repoDir = path.join(tmpDir, 'repo')
      const appDir = path.join(repoDir, 'apps', 'web')
      fs.mkdirSync(path.join(appDir, 'src'), { recursive: true })

      const rootPkgPath = path.join(repoDir, 'package.json')
      fs.writeFileSync(
        rootPkgPath,
        JSON.stringify(
          {
            name: 'monorepo-root',
            private: true,
            workspaces: ['apps/web'],
            resolutions: {
              existing: '1.0.0',
              '@types/react': '18.2.0',
            },
          },
          null,
          2
        ) + '\n'
      )
      fs.writeFileSync(path.join(repoDir, 'yarn.lock'), '')

      const appPkgPath = path.join(appDir, 'package.json')
      fs.writeFileSync(
        appPkgPath,
        JSON.stringify(
          {
            name: '@monorepo/web',
            dependencies: {
              next: '15.5.1',
              react: '19.0.0',
              'react-dom': '19.0.0',
            },
            devDependencies: {
              '@types/react': '19.0.0',
              '@types/react-dom': '19.0.0',
            },
          },
          null,
          2
        ) + '\n'
      )
      writeInstalledPackages(path.join(repoDir, 'node_modules'))

      const result = runUpgradeCli(appDir, fakeBinDir, yarnLogPath)

      expect(result.status).toBe(0)
      const updatedRoot = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'))
      const updatedApp = JSON.parse(fs.readFileSync(appPkgPath, 'utf8'))
      expect(updatedRoot.resolutions).toEqual({
        existing: '1.0.0',
        '@types/react': '19.1.2',
        '@types/react-dom': '19.1.2',
      })
      expect(updatedApp.resolutions).toBeUndefined()
      expect(updatedApp.dependencies.next).toBe('15.5.2')
      expect(fs.readFileSync(yarnLogPath, 'utf8')).toContain('"install"')
    })

    it('updates the standalone app resolutions without touching an unrelated parent workspace manifest', () => {
      const fakeBinDir = createFakeBinaries(tmpDir)
      const yarnLogPath = path.join(tmpDir, 'yarn.log')
      const repoDir = path.join(tmpDir, 'repo')
      const standaloneDir = path.join(repoDir, 'examples', 'standalone')
      fs.mkdirSync(standaloneDir, { recursive: true })

      const rootPkgPath = path.join(repoDir, 'package.json')
      fs.writeFileSync(
        rootPkgPath,
        JSON.stringify(
          {
            name: 'parent-repo',
            private: true,
            workspaces: ['packages/*'],
            resolutions: { parentPin: '1.0.0' },
          },
          null,
          2
        ) + '\n'
      )
      fs.writeFileSync(path.join(repoDir, 'yarn.lock'), '')

      const standalonePkgPath = path.join(standaloneDir, 'package.json')
      fs.writeFileSync(
        standalonePkgPath,
        JSON.stringify(
          {
            name: 'standalone-example',
            dependencies: {
              next: '15.5.1',
              react: '19.0.0',
              'react-dom': '19.0.0',
            },
            devDependencies: {
              '@types/react': '19.0.0',
              '@types/react-dom': '19.0.0',
            },
            resolutions: {
              '@types/react': '18.2.0',
            },
          },
          null,
          2
        ) + '\n'
      )
      fs.writeFileSync(path.join(standaloneDir, 'yarn.lock'), '')
      writeInstalledPackages(path.join(standaloneDir, 'node_modules'))

      const result = runUpgradeCli(standaloneDir, fakeBinDir, yarnLogPath)

      expect(result.status).toBe(0)
      const updatedParent = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'))
      const updatedStandalone = JSON.parse(
        fs.readFileSync(standalonePkgPath, 'utf8')
      )
      expect(updatedParent.resolutions).toEqual({ parentPin: '1.0.0' })
      expect(updatedStandalone.resolutions).toEqual({
        '@types/react': '19.1.2',
        '@types/react-dom': '19.1.2',
      })
      expect(updatedStandalone.dependencies.next).toBe('15.5.2')
    })
  })
})
