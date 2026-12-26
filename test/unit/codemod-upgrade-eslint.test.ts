import fs from 'fs'
import os from 'os'
import path from 'path'
import { satisfies } from 'semver'
import { eslintSpecifierSatisfiesPeer } from '../../packages/next-codemod/lib/eslint-specifier'

const codemodDir = path.join(__dirname, '../../packages/next-codemod')

// Published versions served by the mocked `npm view`.
const publishedVersions: Record<string, string[]> = {
  next: ['16.4.6', '16.5.2'],
  eslint: ['8.57.1', '9.0.0', '9.39.5', '10.0.0', '10.4.0'],
}

// Answers the `npm --silent view` queries `runUpgrade` makes, so the test
// doesn't depend on the registry.
function fakeExecSync(command: string): string {
  const match = /^npm --silent view "([^"]+)" (.*)$/.exec(command)
  if (!match) {
    throw new Error(`Unexpected command in test: ${command}`)
  }
  const [, query, args] = match
  const separator = query.lastIndexOf('@')
  const name = query.slice(0, separator)
  const range = query.slice(separator + 1)

  if (args === 'peerDependencies --json') {
    if (name === 'eslint-config-next') {
      return JSON.stringify({ eslint: '>=9.0.0' })
    }
    throw new Error(`Unexpected peerDependencies query in test: ${command}`)
  }
  if (args === '--json' && name === 'next') {
    return JSON.stringify({
      version: range,
      peerDependencies: { react: '^18.2.0 || ^19.0.0' },
    })
  }
  if (args === '--json --field version') {
    const versions = (publishedVersions[name] ?? []).filter((version) =>
      satisfies(version, range)
    )
    return JSON.stringify(versions.length === 1 ? versions[0] : versions)
  }
  throw new Error(`Unexpected npm view query in test: ${command}`)
}

function writeJson(filePath: string, value: unknown) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2))
}

async function upgradeProject(devDependencies: Record<string, string>) {
  const projectDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'codemod-upgrade-eslint-')
  )
  writeJson(path.join(projectDir, 'package.json'), {
    name: 'fixture',
    dependencies: { next: '16.4.6', react: '19.2.0', 'react-dom': '19.2.0' },
    devDependencies,
  })
  for (const [name, version] of [
    ['next', '16.4.6'],
    ['react', '19.2.0'],
  ]) {
    writeJson(path.join(projectDir, 'node_modules', name, 'package.json'), {
      name,
      version,
    })
  }
  fs.mkdirSync(path.join(projectDir, 'app'))

  const originalCwd = process.cwd()
  process.chdir(projectDir)
  try {
    // `upgrade` captures `process.cwd()` when the module loads.
    let runUpgrade: typeof import('../../packages/next-codemod/bin/upgrade').runUpgrade
    jest.isolateModules(() => {
      jest.doMock('child_process', () => ({
        ...jest.requireActual('child_process'),
        execSync: jest.fn(fakeExecSync),
      }))
      jest.doMock(path.join(codemodDir, 'lib/handle-package'), () => ({
        ...jest.requireActual(path.join(codemodDir, 'lib/handle-package')),
        runInstallation: jest.fn(),
      }))
      jest.doMock(path.join(codemodDir, 'bin/transform'), () => ({
        runTransform: jest.fn(),
      }))
      runUpgrade = require(path.join(codemodDir, 'bin/upgrade')).runUpgrade
    })
    await runUpgrade('16.5.2', {
      verbose: false,
      yes: true,
      skipReactUpgrade: true,
      skipEslintUpgrade: false,
    })
    return JSON.parse(
      fs.readFileSync(path.join(projectDir, 'package.json'), 'utf8')
    )
  } finally {
    process.chdir(originalCwd)
    fs.rmSync(projectDir, { recursive: true, force: true })
  }
}

describe('codemod upgrade: eslint selection', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it.each(['10.0.0', '^10.0.0', '^9', '9.0.0'])(
    'keeps eslint %s, which satisfies the eslint-config-next peer range',
    async (eslintSpecifier) => {
      const packageJson = await upgradeProject({
        eslint: eslintSpecifier,
        'eslint-config-next': '16.4.6',
      })

      expect(packageJson.dependencies.next).toBe('16.5.2')
      expect(packageJson.devDependencies).toEqual({
        eslint: eslintSpecifier,
        'eslint-config-next': '16.5.2',
      })
    }
  )

  it.each(['^8', '8.57.1', '^8.57.0 || ^9.0.0', '10.0.0-rc.0', 'latest'])(
    'bumps eslint %s to the highest ESLint 9 release',
    async (eslintSpecifier) => {
      const packageJson = await upgradeProject({
        eslint: eslintSpecifier,
        'eslint-config-next': '16.4.6',
      })

      expect(packageJson.dependencies.next).toBe('16.5.2')
      expect(packageJson.devDependencies).toEqual({
        eslint: '9.39.5',
        'eslint-config-next': '16.5.2',
      })
    }
  )
})

describe('codemod upgrade: @next/playwright', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('upgrades an installed @next/playwright and keeps it in devDependencies', async () => {
    const packageJson = await upgradeProject({ '@next/playwright': '16.4.6' })

    expect(packageJson.dependencies).toEqual({
      next: '16.5.2',
      react: '19.2.0',
      'react-dom': '19.2.0',
    })
    expect(packageJson.devDependencies).toEqual({
      '@next/playwright': '16.5.2',
    })
  })

  it('does not add @next/playwright when it is not installed', async () => {
    const packageJson = await upgradeProject({ typescript: '5.9.3' })

    expect(packageJson.dependencies).toEqual({
      next: '16.5.2',
      react: '19.2.0',
      'react-dom': '19.2.0',
    })
    expect(packageJson.devDependencies).toEqual({ typescript: '5.9.3' })
  })
})

describe('eslintSpecifierSatisfiesPeer', () => {
  // `next-lint-to-eslint-cli` can't migrate a package.json whose eslint
  // specifier semver can't parse, so those keep getting bumped.
  it.each([
    'latest',
    'workspace:*',
    'npm:eslint@9',
    'github:eslint/eslint',
    '',
    '>10.0.0 <9.0.0',
  ])('treats %s as not satisfying instead of throwing', (specifier) => {
    expect(eslintSpecifierSatisfiesPeer(specifier, '>=9.0.0')).toBe(false)
  })

  it.each([
    '^8.57.0 || ^9.0.0',
    '>=8.0.0',
    '*',
    '10.0.0-rc.0',
    '^10.0.0-rc.0',
    '9.0.0-alpha.0',
  ])(
    'rejects overlapping or prerelease specifier %s against a stable peer range',
    (specifier) => {
      expect(eslintSpecifierSatisfiesPeer(specifier, '>=9.0.0')).toBe(false)
    }
  )

  it.each(['^8.57.0 || ^9.0.0', '^8', '8.57.1', '>=8.0.0'])(
    'rejects %s even when the peer range also allows ESLint 8',
    (specifier) => {
      expect(
        eslintSpecifierSatisfiesPeer(specifier, '^7.23.0 || ^8.0.0 || ^9.0.0')
      ).toBe(false)
    }
  )

  it('keeps an ESLint 9 declaration when the peer range also allows ESLint 8', () => {
    expect(
      eslintSpecifierSatisfiesPeer('^9.0.0', '^7.23.0 || ^8.0.0 || ^9.0.0')
    ).toBe(true)
  })
})
