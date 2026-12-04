import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  classifyJsBuildDiff,
  classifyJsBuildEntries,
  parseGitNameStatusZ,
} from '../../scripts/storm/classify-js-build.mjs'
import {
  computeStarterInputsHash,
  STARTER_INPUT_FILES,
} from '../../scripts/storm/prewarm-e2e.mjs'
import {
  applyPrewarmedStarter,
  toRepoRelativePath,
} from '../../scripts/storm/run-tests.mjs'
import { buildStormInvocation } from '../../scripts/storm/test.mjs'
import { nextjsReactPeerVersion } from '../lib/default-test-deps'

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeFile(root: string, relPath: string, content: string): void {
  const fullPath = path.join(root, relPath)
  fs.mkdirSync(path.dirname(fullPath), { recursive: true })
  fs.writeFileSync(fullPath, content)
}

function initGitRepo(root: string): {
  git: (...args: string[]) => string
  commit: (message: string) => string
} {
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  git('init', '-q')
  const commit = (message: string) => {
    git('add', '-A')
    git(
      '-c',
      'user.email=storm-test@vercel.invalid',
      '-c',
      'user.name=Storm Test',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      message
    )
    return git('rev-parse', 'HEAD')
  }
  return { git, commit }
}

describe('storm JS build classifier', () => {
  it('classifies pure non-JS, non-bundled next src, bundled next src, and full builds', () => {
    expect(classifyJsBuildEntries([])).toBe('none')
    expect(
      classifyJsBuildEntries([
        { status: 'M', path: 'test/lib/create-next-install.js' },
        { status: 'M', path: 'crates/next-core/src/lib.rs' },
        { status: 'M', path: 'scripts/storm/run-tests.mjs' },
      ])
    ).toBe('none')
    expect(
      classifyJsBuildEntries([
        { status: 'M', path: 'packages/next/src/cli/next-dev.ts' },
        { status: 'A', path: 'packages/next/src/telemetry/events/new.ts' },
      ])
    ).toBe('next-src-no-bundle')
    expect(
      classifyJsBuildEntries([
        { status: 'M', path: 'packages/next/src/server/next-server.ts' },
      ])
    ).toBe('next-src-bundle')
    expect(
      classifyJsBuildEntries([
        { status: 'M', path: 'packages/next/src/server/next-server.ts' },
        { status: 'M', path: 'docs/01-app/index.mdx' },
      ])
    ).toBe('full')
    expect(
      classifyJsBuildEntries([
        { status: 'T', path: 'packages/next/src/cli/next-dev.ts' },
      ])
    ).toBe('full')
  })

  it('rejects malformed NUL-delimited name-status output', () => {
    expect(() => parseGitNameStatusZ('M\0only-status\0dangling\0')).toThrow()
  })

  it('triggers a full build when a framework source file is renamed into an ignored directory', () => {
    const repo = makeTempDir('storm-classify-')
    try {
      const { git, commit } = initGitRepo(repo)
      writeFile(
        repo,
        'packages/next/src/sample.ts',
        'export const sample = 1\n'.repeat(20)
      )
      writeFile(repo, 'test/existing.test.ts', 'test("ok", () => {})\n')
      const base = commit('base')

      git('mv', 'packages/next/src/sample.ts', 'test/sample.ts')
      commit('move source out of packages/next/src')

      // Even if git config enables copy/rename detection, `--no-renames` must
      // report the removal under packages/next/src/ and select a full build.
      git('config', 'diff.renames', 'copies')
      expect(classifyJsBuildDiff(base, repo)).toBe('full')
    } finally {
      fs.rmSync(repo, { recursive: true, force: true })
    }
  })

  it('triggers a full build when a file is renamed within packages/next/src/', () => {
    const repo = makeTempDir('storm-classify-rename-')
    try {
      const { git, commit } = initGitRepo(repo)
      writeFile(repo, 'packages/next/src/cli/old.ts', 'export const a = 1\n')
      const base = commit('base')

      git('mv', 'packages/next/src/cli/old.ts', 'packages/next/src/cli/new.ts')
      commit('rename inside next src')

      expect(classifyJsBuildDiff(base, repo)).toBe('full')
    } finally {
      fs.rmSync(repo, { recursive: true, force: true })
    }
  })
})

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
        'node',
        'scripts/storm/run-tests.mjs',
        testRel,
      ])

      const afterDoubleDash = buildStormInvocation(
        ['--mode', 'start', '--bundler', 'webpack', '--', absTestPath],
        repoRoot
      )
      expect(afterDoubleDash.finalArgs).toEqual([
        'exec',
        '--',
        'node',
        'scripts/storm/run-tests.mjs',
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
})
