import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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
