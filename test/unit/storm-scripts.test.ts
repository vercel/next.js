import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as tar from 'next/dist/compiled/tar'
import { trace } from 'next/dist/trace'
import {
  computeStarterInputsHash,
  STARTER_INPUT_FILES,
} from '../../scripts/storm/prewarm-e2e.mjs'
import {
  applyPrewarmedStarter,
  buildEnv,
  parseArgs,
  toRepoRelativePath,
} from '../../scripts/storm/run-tests.mjs'
import { buildStormInvocation } from '../../scripts/storm/test.mjs'
import { createNextInstall } from '../lib/create-next-install'
import { nextjsReactPeerVersion } from '../lib/default-test-deps'

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeFile(root: string, relPath: string, content: string): void {
  const fullPath = path.join(root, relPath)
  fs.mkdirSync(path.dirname(fullPath), { recursive: true })
  fs.writeFileSync(fullPath, content)
}

describe('storm starter cache invalidation', () => {
  function createFakeRepoAndStarter() {
    const root = makeTempDir('storm-starter-')
    const repoRoot = path.join(root, 'repo')
    const starterDir = path.join(root, 'starter')
    const nativeDir = path.join(root, 'native')
    const tarballPath = path.join(root, 'next.tgz')
    const manifestPath = path.join(root, 'starter.json')

    for (const relPath of STARTER_INPUT_FILES) {
      writeFile(repoRoot, relPath, `// fixture ${relPath}\n`)
    }
    fs.mkdirSync(starterDir, { recursive: true })
    fs.mkdirSync(nativeDir, { recursive: true })
    fs.writeFileSync(path.join(nativeDir, 'next-swc.linux-x64-gnu.node'), '')
    fs.writeFileSync(tarballPath, 'tarball')

    const inputsHash = computeStarterInputsHash(repoRoot)
    const manifest = {
      starterDir,
      pkgPaths: [['next', tarballPath]],
      nativeDir,
      reactVersion: nextjsReactPeerVersion,
      inputsHash,
    }
    fs.writeFileSync(manifestPath, JSON.stringify(manifest))

    return { root, repoRoot, starterDir, nativeDir, manifestPath, manifest }
  }

  it('reuses the starter when inputsHash, reactVersion, and artifacts match', () => {
    const fixture = createFakeRepoAndStarter()
    try {
      const env: Record<string, string> = {}
      expect(
        applyPrewarmedStarter(
          { bundler: 'turbo' },
          env,
          fixture.manifestPath,
          fixture.repoRoot
        )
      ).toBe(true)
      expect(env.NEXT_TEST_STARTER).toBe(fixture.starterDir)
      expect(env.NEXT_TEST_NATIVE_DIR).toBe(fixture.nativeDir)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  })

  describe('isolated fixture installs', () => {
    let root: string
    let starterDir: string
    const marker = 'node_modules/from-starter'
    const options = { parentSpan: trace('starter') }

    beforeAll(async () => {
      // Expand Windows 8.3 short paths (e.g. RUNNER~1) so tarballs share a
      // prefix with fs.promises.realpath in createNextInstall.
      root = fs.realpathSync.native(makeTempDir('storm-install-'))
      // Like packPackages, supply absolute tarball paths. pnpm writes
      // relative file: resolutions for these in the lockfile.
      const pkgPaths = await Promise.all(
        ['next', '@next/env'].map(async (name) => {
          const dir = path.join(root, name)
          const tarball = path.join(dir, 'packed.tgz')
          const next = name === 'next'
          writeFile(
            dir,
            'package/package.json',
            JSON.stringify({
              name,
              version: '1.0.0',
              dependencies: next ? { '@next/env': '1.0.0' } : undefined,
              bin: next ? { next: 'cli.js' } : undefined,
            })
          )
          if (next) {
            writeFile(dir, 'package/cli.js', '#!/usr/bin/env node\n')
            writeFile(dir, 'package/go/go.mod', 'module nextjs.org/go\n')
            writeFile(dir, 'package/go/proxy/proxy.go', 'package proxy\n')
          }
          await tar.c({ file: tarball, cwd: dir, gzip: true }, ['package'])
          return [name, tarball]
        })
      )
      jest.replaceProperty(process, 'env', {
        ...process.env,
        NEXT_TEST_DIR: root,
        NEXT_TEST_PKG_PATHS: JSON.stringify(pkgPaths),
      })
      starterDir = (await createNextInstall(options)).installDir
      writeFile(starterDir, marker, '')
    })

    afterAll(() => {
      jest.restoreAllMocks()
      fs.rmSync(root, { recursive: true, force: true })
    })

    it('preserves relative symlinks and isolates pnpm metadata, shims and Go inputs', async () => {
      const { installDir } = await createNextInstall({ ...options, starterDir })
      expect(fs.existsSync(path.join(installDir, marker))).toBe(
        process.platform !== 'win32'
      )
      // A dereferenced link or one pointing back to the starter would
      // change where Next resolves its own dependencies.
      const relativeNextPath = (dir: string) =>
        path.relative(dir, fs.realpathSync(path.join(dir, 'node_modules/next')))
      expect(relativeNextPath(installDir)).toBe(relativeNextPath(starterDir))

      // Even read-only SDK files need private inodes: creating a sibling
      // fixture changes ctime on every hard link to the starter.
      if (process.platform === 'linux') {
        for (const file of ['go.mod', 'proxy/proxy.go']) {
          const sdkFile = path.join('node_modules/next/go', file)
          const original = fs.statSync(path.join(starterDir, sdkFile))
          const copy = fs.statSync(path.join(installDir, sdkFile))
          expect([copy.dev, copy.ino]).not.toEqual([original.dev, original.ino])
        }
      }

      for (const file of [
        'pnpm-lock.yaml',
        'node_modules/.modules.yaml',
        'node_modules/.pnpm-workspace-state-v1.json',
        'node_modules/.pnpm/lock.yaml',
        'node_modules/.bin/next',
        'node_modules/next/node_modules/.bin/next',
      ]) {
        const original = fs.readFileSync(path.join(starterDir, file), 'utf8')
        fs.writeFileSync(path.join(installDir, file), 'changed by fixture')
        expect(fs.readFileSync(path.join(starterDir, file), 'utf8')).toBe(
          original
        )
      }
    })

    it('installs afresh for a custom pnpm linker', async () => {
      const custom = await createNextInstall({
        ...options,
        starterDir,
        beforeInstall: async (_, dir) => {
          writeFile(dir, 'pnpm-workspace.yaml', 'nodeLinker: hoisted\n')
        },
      })
      expect(fs.existsSync(path.join(custom.installDir, marker))).toBe(false)
    })

    it('installs afresh when nesting would break relative tarball paths', async () => {
      const nested = path.join(root, 'next-test-runs')
      fs.mkdirSync(nested)
      process.env.NEXT_TEST_DIR = nested
      try {
        const { installDir } = await createNextInstall({
          ...options,
          starterDir,
        })
        expect(fs.existsSync(path.join(installDir, marker))).toBe(false)
        expect(
          fs.readFileSync(path.join(installDir, 'pnpm-lock.yaml'), 'utf8')
        ).toContain('file:../../next/packed.tgz')
      } finally {
        process.env.NEXT_TEST_DIR = root
      }
    })

    it.each([
      '.',
      'package.json',
      'pnpm-workspace.yaml',
      'pnpm-lock.yaml',
      'node_modules',
      'node_modules/.modules.yaml',
      'node_modules/.pnpm/lock.yaml',
    ])('installs afresh when starter/%s is missing', async (file) => {
      const source = path.join(starterDir, file)
      const moved = path.join(root, 'moved')
      fs.renameSync(source, moved)
      try {
        const { installDir } = await createNextInstall({
          ...options,
          starterDir,
        })
        expect(fs.existsSync(path.join(installDir, marker))).toBe(false)
        expect(fs.existsSync(path.join(installDir, 'node_modules/next'))).toBe(
          true
        )
      } finally {
        fs.renameSync(moved, source)
      }
    })
  })

  it('invalidates the starter when test/lib/create-next-install.js changes', () => {
    const fixture = createFakeRepoAndStarter()
    try {
      writeFile(
        fixture.repoRoot,
        'test/lib/create-next-install.js',
        '// modified installer\n'
      )
      const env: Record<string, string> = {}
      expect(
        applyPrewarmedStarter(
          { bundler: 'turbo' },
          env,
          fixture.manifestPath,
          fixture.repoRoot
        )
      ).toBe(false)
      expect(env.NEXT_TEST_STARTER).toBeUndefined()
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  })

  it('reuses the Storm snapshot starter after a runner-only edit', () => {
    const fixture = createFakeRepoAndStarter()
    try {
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: fixture.repoRoot })
      git('init', '--quiet')
      git('add', '--all')
      git(
        '-c',
        'user.name=Storm test',
        '-c',
        'user.email=storm@example.com',
        '-c',
        'commit.gpgsign=false',
        '-c',
        `core.hooksPath=${path.join(fixture.root, 'hooks')}`,
        'commit',
        '--quiet',
        '-m',
        'snapshot source'
      )
      writeFile(
        fixture.repoRoot,
        'run-tests.js',
        '// changed file scheduling\n'
      )

      const env = { STORM_RUN: '{}' }
      expect(
        applyPrewarmedStarter(
          { bundler: 'turbo' },
          env,
          fixture.manifestPath,
          fixture.repoRoot
        )
      ).toBe(true)
      expect(env).toHaveProperty('NEXT_TEST_STARTER', fixture.starterDir)

      writeFile(
        fixture.repoRoot,
        'test/lib/create-next-install.js',
        '// changed install\n'
      )
      expect(
        applyPrewarmedStarter(
          { bundler: 'turbo' },
          { STORM_RUN: '{}' },
          fixture.manifestPath,
          fixture.repoRoot
        )
      ).toBe(false)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  })

  it('invalidates the starter when manifest lacks inputsHash or mismatches default/override React version', () => {
    const fixture = createFakeRepoAndStarter()
    try {
      // Mismatched override React version
      expect(
        applyPrewarmedStarter(
          { bundler: 'turbo' },
          { NEXT_TEST_REACT_VERSION: '19.9.9' },
          fixture.manifestPath,
          fixture.repoRoot
        )
      ).toBe(false)

      // Mismatched default React version (no NEXT_TEST_REACT_VERSION set)
      fs.writeFileSync(
        fixture.manifestPath,
        JSON.stringify({ ...fixture.manifest, reactVersion: '18.0.0' })
      )
      expect(
        applyPrewarmedStarter(
          { bundler: 'turbo' },
          {},
          fixture.manifestPath,
          fixture.repoRoot
        )
      ).toBe(false)

      // Legacy manifest without inputsHash
      const { inputsHash: _omitted, ...legacyManifest } = fixture.manifest
      fs.writeFileSync(fixture.manifestPath, JSON.stringify(legacyManifest))
      expect(
        applyPrewarmedStarter(
          { bundler: 'turbo' },
          {},
          fixture.manifestPath,
          fixture.repoRoot
        )
      ).toBe(false)
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true })
    }
  })
})

describe('storm host path forwarding', () => {
  const runnerCommand =
    process.platform === 'win32'
      ? ['node', 'scripts/storm/run-tests.mjs']
      : ['./scripts/storm/run-tests.mjs']

  it('normalizes absolute host test paths to repo-relative paths for the sandbox', () => {
    const repoRoot = makeTempDir('storm-paths-')
    try {
      const testRel = 'test/e2e/sample/sample.test.ts'
      writeFile(repoRoot, testRel, 'test("ok", () => {})\n')

      const absTestPath = path.join(repoRoot, testRel)

      expect(toRepoRelativePath(absTestPath, repoRoot)).toBe(testRel)

      const regular = buildStormInvocation([absTestPath], repoRoot)
      expect(regular.finalArgs).toEqual([
        'exec',
        '--',
        ...runnerCommand,
        testRel,
      ])

      const afterDoubleDash = buildStormInvocation(
        ['--mode', 'start', '--bundler', 'webpack', '--', absTestPath],
        repoRoot
      )
      expect(afterDoubleDash.finalArgs).toEqual([
        'exec',
        '--',
        ...runnerCommand,
        '--mode',
        'start',
        '--bundler',
        'webpack',
        '--',
        testRel,
      ])
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  it('forwards repeated --mode flags and Storm options via yargs', () => {
    const repoRoot = makeTempDir('storm-flags-')
    try {
      const testRel = 'test/e2e/sample/sample.test.ts'
      writeFile(repoRoot, testRel, 'test("ok", () => {})\n')

      const multiMode = buildStormInvocation(
        [
          '--sandboxes',
          '4',
          '-p',
          'my-project',
          '--show-failures=false',
          '--require-snapshot',
          '--mode',
          'dev',
          '--mode',
          'start',
          '--experimental',
          testRel,
        ],
        repoRoot
      )
      expect(multiMode.finalArgs).toEqual([
        'exec',
        '--sandboxes',
        '4',
        '--project',
        'my-project',
        '--show-failures=false',
        '--require-snapshot',
        '--',
        ...runnerCommand,
        '--group',
        '{sandbox+1}/{sandboxes}',
        '--mode',
        'dev',
        '--mode',
        'start',
        '--experimental',
        testRel,
      ])

      expect(() =>
        buildStormInvocation(['--unknown-flag', testRel], repoRoot)
      ).toThrow(/Unknown argument/)

      expect(() =>
        buildStormInvocation(['--mode', 'deploy', testRel], repoRoot)
      ).toThrow(/Invalid --mode "deploy"/)
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true })
    }
  })
})

describe('storm run-tests argument parsing and env', () => {
  it('parses repeated --mode flags, deduplicates them, and sets mode/bundler env per mode', () => {
    const opts = parseArgs([
      '--mode',
      'dev',
      '--mode',
      'start',
      '--mode',
      'dev',
      '--bundler',
      'turbo',
      '-g',
      '1/4',
      'test/e2e/sample/sample.test.ts',
    ])

    expect(opts.modes).toEqual(['dev', 'start'])
    expect(opts.bundler).toBe('turbo')
    expect(opts.group).toBe('1/4')
    expect(opts.tests).toEqual(['test/e2e/sample/sample.test.ts'])

    const devEnv = buildEnv(opts, 'dev', {
      NODE_ENV: 'test',
      TURBOPACK_BUILD: '1',
    })
    expect(devEnv.NEXT_TEST_MODE).toBe('dev')
    expect(devEnv.IS_TURBOPACK_TEST).toBe('1')
    expect(devEnv.TURBOPACK_DEV).toBe('1')
    expect(devEnv.TURBOPACK_BUILD).toBeUndefined()

    const startEnv = buildEnv(opts, 'start', {
      NODE_ENV: 'test',
      TURBOPACK_DEV: '1',
    })
    expect(startEnv.NEXT_TEST_MODE).toBe('start')
    expect(startEnv.IS_TURBOPACK_TEST).toBe('1')
    expect(startEnv.TURBOPACK_BUILD).toBe('1')
    expect(startEnv.TURBOPACK_DEV).toBeUndefined()

    const webpackEnv = buildEnv({ ...opts, bundler: 'webpack' }, 'dev', {
      NODE_ENV: 'test',
      TURBOPACK_DEV: '1',
    })
    expect(webpackEnv.IS_WEBPACK_TEST).toBe('1')
    expect(webpackEnv.IS_TURBOPACK_TEST).toBeUndefined()
    expect(webpackEnv.TURBOPACK_DEV).toBeUndefined()
  })
})
