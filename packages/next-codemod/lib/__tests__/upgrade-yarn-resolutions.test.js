const fs = require('fs')
const os = require('os')
const path = require('path')
const {
  findYarnWorkspaceRoot,
  writeOverridesField,
} = require('../../bin/upgrade')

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
})
