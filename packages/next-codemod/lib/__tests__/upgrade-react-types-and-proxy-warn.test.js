const { spawnSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')
const {
  buildReactTypesCodemodCommand,
  hasTypeScriptProject,
} = require('../../bin/upgrade')
const middlewareToProxy = require('../../transforms/middleware-to-proxy').default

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
    } else if (queryArg.startsWith('@types/react@') || queryArg.startsWith('@types/react-dom@')) {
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

  const fakeNpxScript = path.join(fakeBinDir, 'npx-shim.js')
  fs.writeFileSync(
    fakeNpxScript,
    `
const fs = require('fs')
const args = process.argv.slice(2)
const logFile = process.env.FAKE_NPX_LOG
if (logFile) {
  fs.appendFileSync(logFile, JSON.stringify(args) + '\\n')
}
if (
  process.env.FAKE_TYPES_CODEMOD_FAIL === '1' &&
  args.some((arg) => arg.startsWith('types-react-codemod'))
) {
  process.stderr.write('npm error EBADENGINE Unsupported engine\\n')
  process.exit(1)
}
process.exit(0)
`
  )

  for (const [name, script] of [
    ['npm', fakeNpmScript],
    ['npx', fakeNpxScript],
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

function writeInstalledPackages(nodeModulesDir, extraPackages = []) {
  for (const [pkgName, version] of [
    ['next', '15.5.1'],
    ['react', '18.3.1'],
    ['react-dom', '18.3.1'],
    ...extraPackages,
  ]) {
    const dir = path.join(nodeModulesDir, pkgName)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: pkgName, version })
    )
  }
}

function runUpgradeCli(appDir, fakeBinDir, npxLogPath, extraEnv = {}) {
  const env = {
    ...process.env,
    PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH || ''}`,
    FAKE_NPX_LOG: npxLogPath,
    ...extraEnv,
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

function readLoggedNpxCalls(npxLogPath) {
  if (!fs.existsSync(npxLogPath)) {
    return []
  }
  return fs
    .readFileSync(npxLogPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

describe('@next/codemod React types JS filter and proxy import warnings', () => {
  let tmpDir

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'next-codemod-9d-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('skips types-react-codemod for pure JS projects and enables it for standard and custom-tsconfig TS projects', () => {
    expect(
      hasTypeScriptProject(tmpDir, { dependencies: { next: '16.0.0' } })
    ).toBe(false)
    expect(
      hasTypeScriptProject(tmpDir, {
        devDependencies: { typescript: '^5.8.0' },
      })
    ).toBe(true)

    const customTsDir = path.join(tmpDir, 'custom-tsconfig')
    fs.mkdirSync(customTsDir, { recursive: true })
    fs.writeFileSync(path.join(customTsDir, 'web.tsconfig.json'), '{}')
    expect(hasTypeScriptProject(customTsDir, {})).toBe(true)

    const nextConfigTsPathDir = path.join(tmpDir, 'next-config-tsconfig-path')
    fs.mkdirSync(nextConfigTsPathDir, { recursive: true })
    fs.writeFileSync(
      path.join(nextConfigTsPathDir, 'next.config.js'),
      `module.exports = { typescript: { tsconfigPath: './configs/custom.json' } }\n`
    )
    expect(hasTypeScriptProject(nextConfigTsPathDir, {})).toBe(true)

    fs.writeFileSync(path.join(tmpDir, 'tsconfig.json'), '{}')
    expect(hasTypeScriptProject(tmpDir, {})).toBe(true)
  })

  it('excludes .js/.jsx/.mjs/.cjs files in the types-react-codemod command', () => {
    const cmd = buildReactTypesCodemodCommand('npx --yes')
    expect(cmd).toContain(
      '--ignore-pattern "**/{node_modules/**,*.js,*.jsx,*.mjs,*.cjs}"'
    )
    expect(cmd).toContain('types-react-codemod@latest --yes')
  })

  it('warns when middleware-to-proxy renames a file importing next/router or client React APIs', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      middlewareToProxy({
        path: path.join(tmpDir, 'src', 'middleware.ts'),
        source: `
import { createContext } from 'react'
import Router from 'next/router'
import { NextResponse } from 'next/server'

export function middleware() {
  void createContext
  void Router
  return NextResponse.next()
}
`,
      })

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('react (createContext), next/router')
      )
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('react-server')
      )
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('does not warn for type-only or inline type-only imports in middleware-to-proxy', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      middlewareToProxy({
        path: path.join(tmpDir, 'src', 'middleware.ts'),
        source: `
import type { Context } from 'react'
import { type NextRouter } from 'next/router'
import { type Root } from 'react-dom/client'
import { type WithTRPCConfig } from '@trpc/next'
import { NextResponse } from 'next/server'

export function middleware() {
  return NextResponse.next()
}
`,
      })

      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })

  describe('upgrade CLI entry point', () => {
    it('skips types-react-codemod and leaves JS files untouched in a pure JS project upgrading React 18 to 19', () => {
      const fakeBinDir = createFakeBinaries(tmpDir)
      const npxLogPath = path.join(tmpDir, 'npx.log')
      const appDir = path.join(tmpDir, 'js-app')
      fs.mkdirSync(path.join(appDir, 'app'), { recursive: true })
      fs.writeFileSync(
        path.join(appDir, 'package.json'),
        JSON.stringify({
          name: 'js-app',
          packageManager: 'npm@10.0.0',
          dependencies: {
            next: '15.5.1',
            react: '18.3.1',
            'react-dom': '18.3.1',
          },
        })
      )
      fs.writeFileSync(path.join(appDir, 'package-lock.json'), '{}')
      const jsPagePath = path.join(appDir, 'app', 'page.js')
      const originalJsSource = 'export default function Page() { return null }\n'
      fs.writeFileSync(jsPagePath, originalJsSource)
      writeInstalledPackages(path.join(appDir, 'node_modules'))

      const result = runUpgradeCli(appDir, fakeBinDir, npxLogPath)

      expect(result.status).toBe(0)
      const calls = readLoggedNpxCalls(npxLogPath)
      expect(
        calls.some((args) =>
          args.some((arg) => arg.startsWith('types-react-codemod'))
        )
      ).toBe(false)
      expect(fs.readFileSync(jsPagePath, 'utf8')).toBe(originalJsSource)
    })

    it('runs types-react-codemod with JS ignore-pattern for a workspace app using custom tsconfigPath and hoisted typescript', () => {
      const fakeBinDir = createFakeBinaries(tmpDir)
      const npxLogPath = path.join(tmpDir, 'npx.log')
      const repoDir = path.join(tmpDir, 'monorepo')
      const appDir = path.join(repoDir, 'apps', 'web')
      fs.mkdirSync(path.join(appDir, 'app'), { recursive: true })
      fs.writeFileSync(
        path.join(repoDir, 'package.json'),
        JSON.stringify({
          name: 'monorepo',
          private: true,
          devDependencies: { typescript: '^5.8.0' },
        })
      )
      fs.writeFileSync(
        path.join(appDir, 'package.json'),
        JSON.stringify({
          name: '@monorepo/web',
          packageManager: 'npm@10.0.0',
          dependencies: {
            next: '15.5.1',
            react: '18.3.1',
            'react-dom': '18.3.1',
          },
          devDependencies: {
            '@types/react': '^18.3.0',
          },
        })
      )
      fs.writeFileSync(path.join(appDir, 'package-lock.json'), '{}')
      fs.writeFileSync(path.join(appDir, 'web.tsconfig.json'), '{}')
      fs.writeFileSync(
        path.join(appDir, 'next.config.js'),
        `module.exports = { typescript: { tsconfigPath: './web.tsconfig.json' } }\n`
      )
      writeInstalledPackages(path.join(repoDir, 'node_modules'), [
        ['typescript', '5.8.0'],
      ])

      const result = runUpgradeCli(appDir, fakeBinDir, npxLogPath)

      expect(result.status).toBe(0)
      const calls = readLoggedNpxCalls(npxLogPath)
      const typesCall = calls.find((args) =>
        args.some((arg) => arg.startsWith('types-react-codemod'))
      )
      expect(typesCall).toBeDefined()
      expect(typesCall).toContain('--ignore-pattern')
      expect(typesCall).toContain('**/{node_modules/**,*.js,*.jsx,*.mjs,*.cjs}')
      expect(typesCall).toContain('preset-19')
    })

    it('warns instead of aborting when types-react-codemod exits with an error', () => {
      const fakeBinDir = createFakeBinaries(tmpDir)
      const npxLogPath = path.join(tmpDir, 'npx.log')
      const appDir = path.join(tmpDir, 'ts-app')
      fs.mkdirSync(path.join(appDir, 'app'), { recursive: true })
      fs.writeFileSync(
        path.join(appDir, 'package.json'),
        JSON.stringify({
          name: 'ts-app',
          packageManager: 'npm@10.0.0',
          dependencies: {
            next: '15.5.1',
            react: '18.3.1',
            'react-dom': '18.3.1',
          },
          devDependencies: {
            typescript: '^5.8.0',
            '@types/react': '^18.3.0',
          },
        })
      )
      fs.writeFileSync(path.join(appDir, 'package-lock.json'), '{}')
      fs.writeFileSync(path.join(appDir, 'tsconfig.json'), '{}')
      writeInstalledPackages(path.join(appDir, 'node_modules'))

      const result = runUpgradeCli(appDir, fakeBinDir, npxLogPath, {
        FAKE_TYPES_CODEMOD_FAIL: '1',
      })

      expect(result.status).toBe(0)
      expect(result.stderr).toContain(
        'The React 19 Types codemod could not run.'
      )
    })
  })
})
