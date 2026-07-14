import { execFileSync } from 'node:child_process'
import {
  cpSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { loadTsConfigOptions } from 'next/dist/lib/typescript/loadTsConfig'
import { getTypeScriptPackageInfo } from 'next/dist/lib/typescript/runTypeScriptCli'

describe('TypeScript CLI config metadata', () => {
  let testDir: string

  beforeEach(() => {
    testDir = mkdtempSync(path.join(tmpdir(), 'next-tsconfig-origin-'))
    cpSync(path.join(__dirname, 'fixture/project'), testDir, {
      recursive: true,
    })

    const packageDir = path.join(testDir, 'node_modules/@fixture/tsconfig')
    mkdirSync(path.dirname(packageDir), { recursive: true })
    cpSync(path.join(__dirname, 'fixture/tsconfig-package'), packageDir, {
      recursive: true,
    })
    cpSync(
      path.join(__dirname, 'fixture/default-tsconfig-package'),
      path.join(testDir, 'node_modules/@fixture/default-tsconfig'),
      { recursive: true }
    )
    cpSync(
      path.join(__dirname, 'fixture/typescript-esm-package'),
      path.join(testDir, 'node_modules/typescript'),
      { recursive: true }
    )
  })

  afterEach(() => {
    rmSync(testDir, { force: true, recursive: true })
  })

  it('uses the config selected by a package.json tsconfig field', () => {
    const options = loadTsConfigOptions(path.join(testDir, 'tsconfig.json'))

    expect(Array.from(options.paths?.['@fixture/*'] ?? [])).toEqual([
      'source/*',
    ])
    expect(options.pathsBasePath?.split(path.sep).slice(-4)).toEqual([
      'node_modules',
      '@fixture',
      'tsconfig',
      'configs',
    ])
    expect(options.baseUrl).toBeUndefined()
  })

  it('prefers a package tsconfig.json over its JSON main', () => {
    cpSync(
      path.join(__dirname, 'fixture/default-project/tsconfig.json'),
      path.join(testDir, 'tsconfig.json')
    )

    const options = loadTsConfigOptions(path.join(testDir, 'tsconfig.json'))

    expect(Array.from(options.paths?.['@default/*'] ?? [])).toEqual([
      'source/*',
    ])
    expect(options.pathsBasePath?.split(path.sep).slice(-3)).toEqual([
      'node_modules',
      '@fixture',
      'default-tsconfig',
    ])
  })

  it('expands inherited configDir templates from the root config', () => {
    const configPath = path.join(
      __dirname,
      'fixture/config-dir/project/tsconfig.json'
    )

    expect(loadTsConfigOptions(configPath).baseUrl).toBe(
      path.join(path.dirname(configPath), 'base')
    )
  })

  it('uses the JS entry behind an extensionless ESM tsc wrapper', () => {
    const packageInfo = getTypeScriptPackageInfo(testDir)

    expect(packageInfo).toMatchObject({
      version: '7.0.0-test',
      apiPath: undefined,
      tscPath: realpathSync(
        path.join(testDir, 'node_modules/typescript/lib/tsc.js')
      ),
    })
  })

  describe('incremental and composite', () => {
    const on = { compilerOptions: { incremental: true } }
    const off = { compilerOptions: { incremental: false } }

    // Files by path. Strings are written as they are.
    const cases: Array<{
      name: string
      files: Record<string, unknown>
      isUncertain?: boolean
    }> = [
      { name: 'the config itself', files: { 'tsconfig.json': on } },
      {
        name: 'inherited composite',
        files: {
          'tsconfig.json': { extends: './base.json' },
          'base.json': { compilerOptions: { composite: true } },
        },
      },
      {
        name: 'a child that turns it off',
        files: {
          'tsconfig.json': { extends: './base.json', ...off },
          'base.json': on,
        },
      },
      {
        name: 'a child that resets it with null',
        files: {
          'tsconfig.json': {
            extends: './base.json',
            compilerOptions: { incremental: null },
          },
          'base.json': on,
        },
      },
      {
        name: 'the last extended config that sets it',
        files: {
          'tsconfig.json': { extends: ['./a.json', './b.json', './c.json'] },
          'a.json': on,
          'b.json': off,
          'c.json': {},
        },
      },
      {
        name: 'a config with the same name as a directory',
        files: {
          'tsconfig.json': { extends: './base' },
          'base.json': on,
          'base/file.txt': '',
        },
      },
      {
        name: 'an empty extended config',
        files: {
          'tsconfig.json': { extends: './base.json', ...on },
          'base.json': '',
        },
      },
      {
        name: 'a package config next to a JavaScript file of the same name',
        files: {
          'tsconfig.json': { extends: 'pkg/base' },
          'node_modules/pkg/package.json': { name: 'pkg' },
          'node_modules/pkg/base.json': on,
          'node_modules/pkg/base.js': '',
        },
      },
      {
        name: 'package exports with a types condition',
        files: {
          'tsconfig.json': { extends: 'pkg/base' },
          'node_modules/pkg/package.json': {
            name: 'pkg',
            exports: {
              './base': { types: './on.json', default: './off.json' },
            },
          },
          'node_modules/pkg/on.json': on,
          'node_modules/pkg/off.json': off,
        },
        isUncertain: true,
      },
    ]

    it.each(cases)('matches tsc for $name', ({ files, isUncertain }) => {
      const dir = path.join(testDir, 'case')
      for (const [file, content] of Object.entries({
        'index.ts': 'export {}',
        ...files,
      })) {
        mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
        writeFileSync(
          path.join(dir, file),
          typeof content === 'string' ? content : JSON.stringify(content)
        )
      }
      const configPath = path.join(dir, 'tsconfig.json')

      const options = loadTsConfigOptions(configPath)

      // Callers have to ask `tsc` instead.
      expect(Boolean(options.isUncertain)).toBe(Boolean(isUncertain))
      if (isUncertain) {
        return
      }

      const { compilerOptions = {} } = JSON.parse(
        execFileSync(
          process.execPath,
          [
            getTypeScriptPackageInfo(__dirname)!.tscPath!,
            '--showConfig',
            '--project',
            configPath,
          ],
          { encoding: 'utf8' }
        )
      )
      expect(Boolean(options.incremental || options.composite)).toBe(
        Boolean(compilerOptions.incremental || compilerOptions.composite)
      )
    })

    it('is uncertain when an extended config is missing', () => {
      const configPath = path.join(testDir, 'tsconfig.missing.json')
      writeFileSync(configPath, JSON.stringify({ extends: './nope', ...on }))

      expect(loadTsConfigOptions(configPath).isUncertain).toBe(true)
    })
  })
})
