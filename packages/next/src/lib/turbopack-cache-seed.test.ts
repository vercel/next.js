import { execFileSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import * as Log from '../build/output/log'
import { getGitWorktreeInfo, isSameDirectory } from './git-worktree'
import { seedTurbopackCacheIfNeeded } from './turbopack-cache-seed'

const VERSION = 'v-test'

jest.mock('../build/swc', () => ({
  getTurbopackCacheVersion: () => 'v-test',
}))
jest.mock('../build/output/log', () => ({
  info: jest.fn(),
  warn: jest.fn(),
}))

function getGitVersion(): [number, number] | undefined {
  try {
    const out = execFileSync('git', ['--version'], { encoding: 'utf8' })
    const match = out.match(/(\d+)\.(\d+)/)
    return match ? [Number(match[1]), Number(match[2])] : undefined
  } catch {
    return undefined
  }
}

const gitVersion = getGitVersion()
// `git worktree add --relative-paths` was added in git 2.48.
const supportsRelativePaths =
  !!gitVersion &&
  (gitVersion[0] > 2 || (gitVersion[0] === 2 && gitVersion[1] >= 48))
const describeRelativePaths = supportsRelativePaths ? describe : describe.skip

function git(cwd: string, ...args: string[]) {
  execFileSync(
    'git',
    [
      '-c',
      'protocol.file.allow=always',
      '-c',
      'init.defaultBranch=main',
      ...args,
    ],
    {
      cwd,
      stdio: 'pipe',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    }
  )
}

function initRepo(dir: string) {
  fs.mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q')
  fs.writeFileSync(path.join(dir, 'package.json'), '{}')
  fs.writeFileSync(path.join(dir, '.gitignore'), '.next\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-qm', 'init')
}

function cacheDir(projectDir: string) {
  return path.join(projectDir, '.next', 'cache', 'turbopack', VERSION)
}

function writeCache(projectDir: string, label: string, commitTime: string) {
  const dir = cacheDir(projectDir)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'CURRENT'),
    JSON.stringify({ commit_time: commitTime })
  )
  fs.writeFileSync(path.join(dir, '00000001.sst'), label)
}

function seed(projectDir: string) {
  seedTurbopackCacheIfNeeded({
    projectDir,
    distDir: path.join(projectDir, '.next'),
  })
}

function readSeeded(projectDir: string): string | undefined {
  const sst = path.join(cacheDir(projectDir), '00000001.sst')
  return fs.existsSync(sst) ? fs.readFileSync(sst, 'utf8') : undefined
}

describe('turbopack cache seeding from git worktrees', () => {
  let root: string
  let main: string

  beforeAll(() => {
    if (!gitVersion) {
      throw new Error(
        'These tests need the `git` CLI on PATH to create temporary repositories.'
      )
    }
  })

  beforeEach(() => {
    // Git writes fully resolved paths: macOS tmpdir is a symlink, and Windows
    // tmpdir can be an 8.3 short path, which only the native realpath expands.
    root = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'next-seed-worktree-'))
    )
    main = path.join(root, 'main')
    initRepo(main)
    writeCache(main, 'MAIN_CACHE', '2025-01-01T00:00:01Z')
  })

  afterEach(() => {
    jest.restoreAllMocks()
    jest.mocked(Log.warn).mockClear()
    fs.rmSync(root, { recursive: true, force: true })
  })

  function addSubmodule(superproject: string, subPath: string, name?: string) {
    const src = path.join(root, `src-${path.basename(subPath)}`)
    if (!fs.existsSync(src)) initRepo(src)
    git(
      superproject,
      'submodule',
      'add',
      '-q',
      ...(name ? ['--name', name] : []),
      src,
      subPath
    )
    git(superproject, 'commit', '-qm', `add ${subPath}`)
    return path.join(superproject, subPath)
  }

  function expectNotSeeded(projectDir: string) {
    expect(getGitWorktreeInfo(projectDir)).toBeUndefined()
    seed(projectDir)
    expect(readSeeded(projectDir)).toBeUndefined()
  }

  describe('does not seed', () => {
    it('a submodule with a relative gitdir', () => {
      expectNotSeeded(addSubmodule(main, 'sub'))
    })

    it('a nested submodule with a relative gitdir', () => {
      expectNotSeeded(addSubmodule(main, 'libs/nested'))
    })

    it('a submodule with an absolute gitdir', () => {
      const sub = addSubmodule(main, 'sub')
      // Git on Windows marks `.git` hidden, which can't be opened for writing.
      fs.rmSync(path.join(sub, '.git'))
      fs.writeFileSync(
        path.join(sub, '.git'),
        `gitdir: ${path.join(main, '.git', 'modules', 'sub')}\n`
      )
      // Sanity check that git accepts the absolute pointer.
      git(sub, 'status')
      expectNotSeeded(sub)
    })

    it('a submodule inside a linked worktree', () => {
      addSubmodule(main, 'sub')
      const wt = path.join(root, 'wt')
      git(main, 'worktree', 'add', '-q', wt)
      git(wt, 'submodule', 'update', '-q', '--init')
      expectNotSeeded(path.join(wt, 'sub'))
    })

    it('a linked worktree of a submodule', () => {
      const sub = addSubmodule(main, 'sub')
      writeCache(sub, 'SUBMODULE_CACHE', '2025-01-01T00:00:02Z')
      const subWt = path.join(root, 'sub-wt')
      git(sub, 'worktree', 'add', '-q', subWt)
      expectNotSeeded(subWt)
    })

    it('a submodule whose name ends in .git, and its worktree', () => {
      const sub = addSubmodule(main, 'dotgit', 'weird/.git')
      expectNotSeeded(sub)
      const subWt = path.join(root, 'dotgit-wt')
      git(sub, 'worktree', 'add', '-q', subWt)
      expectNotSeeded(subWt)
    })

    it.each([
      'bare = true',
      'bare = yes',
      'bare',
      '[core] bare = true',
      '[CORE]Bare = TRUE',
    ])('a worktree of a bare repository (config line `%s`)', (bareLine) => {
      // A bare repository at `<container>/.git` has no main working tree,
      // so `<container>` must not be treated as one.
      const container = path.join(root, 'container')
      const bare = path.join(container, '.git')
      git(root, 'clone', '-q', '--bare', main, bare)
      writeCache(container, 'CONTAINER_CACHE', '2025-01-01T00:00:02Z')
      const configPath = path.join(bare, 'config')
      fs.writeFileSync(
        configPath,
        fs
          .readFileSync(configPath, 'utf8')
          .replace(/^(\s*)bare\s*=.*$/m, `$1${bareLine}`)
      )
      // Sanity check that git reads every spelling as `core.bare = true`.
      // (`rev-parse --is-bare-repository` inside the git dir would also
      // report true with the key unset, so check the config value itself.)
      expect(
        execFileSync('git', ['config', '--type=bool', '--get', 'core.bare'], {
          cwd: bare,
          encoding: 'utf8',
        }).trim()
      ).toBe('true')
      const wt = path.join(root, 'bare-wt')
      git(bare, 'worktree', 'add', '-q', wt, 'main')
      expectNotSeeded(wt)
    })

    it('an independent repository nested in a linked worktree', () => {
      const wt = path.join(root, 'wt')
      git(main, 'worktree', 'add', '-q', wt)
      const innerMain = path.join(main, 'inner')
      initRepo(innerMain)
      writeCache(innerMain, 'INNER_CACHE', '2025-01-01T00:00:02Z')
      const inner = path.join(wt, 'inner')
      initRepo(inner)
      expectNotSeeded(inner)
    })
  })

  describe('seeds', () => {
    it('a linked worktree from the main checkout, hardlinking immutable files', () => {
      const wt = path.join(root, 'wt')
      git(main, 'worktree', 'add', '-q', wt)

      expect(getGitWorktreeInfo(wt)).toMatchObject({
        worktreeRoot: wt,
        mainRepoRoot: main,
      })
      seed(wt)
      expect(readSeeded(wt)).toBe('MAIN_CACHE')

      const stat = (dir: string, file: string) =>
        fs.statSync(path.join(cacheDir(dir), file))
      expect(stat(wt, '00000001.sst').ino).toBe(stat(main, '00000001.sst').ino)
      expect(stat(wt, 'CURRENT').ino).not.toBe(stat(main, 'CURRENT').ino)
    })

    describeRelativePaths('with --relative-paths', () => {
      it('a worktree created with --relative-paths', () => {
        const wt = path.join(root, 'wt-rel')
        git(main, 'worktree', 'add', '-q', '--relative-paths', wt)

        expect(getGitWorktreeInfo(wt)).toMatchObject({ mainRepoRoot: main })
        seed(wt)
        expect(readSeeded(wt)).toBe('MAIN_CACHE')
      })

      it('from the newest sibling worktree created with --relative-paths', () => {
        const wt = path.join(root, 'wt')
        git(main, 'worktree', 'add', '-q', wt)
        const sibling = path.join(root, 'wt-rel')
        git(main, 'worktree', 'add', '-q', '--relative-paths', sibling)
        writeCache(sibling, 'SIBLING_CACHE', '2025-01-01T00:00:09Z')

        seed(wt)
        expect(readSeeded(wt)).toBe('SIBLING_CACHE')
      })
    })
  })

  describe('path aliases', () => {
    // Always returns a different spelling of `dir` that refers to the same
    // directory: a symlink on POSIX, a junction on Windows (no privileges
    // needed).
    function aliasOf(dir: string): string {
      const link = path.join(root, `alias-${path.basename(dir)}`)
      fs.symlinkSync(
        dir,
        link,
        process.platform === 'win32' ? 'junction' : 'dir'
      )
      expect(link).not.toBe(dir)
      return link
    }

    function writeCacheAt(versionDir: string, label: string, time: string) {
      fs.mkdirSync(versionDir, { recursive: true })
      fs.writeFileSync(
        path.join(versionDir, 'CURRENT'),
        JSON.stringify({ commit_time: time })
      )
      fs.writeFileSync(path.join(versionDir, '00000001.sst'), label)
    }

    // Seeds `projectDir` (an alias spelling) and asserts the current worktree
    // was never probed as a seed source under git's spelling of its path.
    function seedWithoutProbingSelf(
      projectDir: string,
      distDir: string,
      currentVersionDirAsGitSpellsIt: string
    ) {
      const readSpy = jest.spyOn(fs, 'readFileSync')
      seedTurbopackCacheIfNeeded({ projectDir, distDir })
      const selfCurrent = path.join(currentVersionDirAsGitSpellsIt, 'CURRENT')
      const probed = readSpy.mock.calls.map(([p]) => path.resolve(String(p)))
      expect(probed).not.toContain(selfCurrent)
      readSpy.mockRestore()
    }

    it('treats aliases of the same directory as the same', () => {
      const wt = path.join(root, 'wt')
      git(main, 'worktree', 'add', '-q', wt)
      expect(isSameDirectory(wt, wt)).toBe(true)
      expect(isSameDirectory(wt, main)).toBe(false)
      expect(isSameDirectory(wt, path.join(root, 'missing'))).toBe(false)
      expect(isSameDirectory(aliasOf(wt), wt)).toBe(true)
    })

    it('seeds a worktree reached through an alias without probing itself', () => {
      const wt = path.join(root, 'wt')
      git(main, 'worktree', 'add', '-q', wt)
      const alias = aliasOf(wt)
      expect(getGitWorktreeInfo(alias)).toMatchObject({
        worktreeRoot: alias,
        mainRepoRoot: main,
        isChild: false,
      })
      seedWithoutProbingSelf(alias, path.join(alias, '.next'), cacheDir(wt))
      expect(readSeeded(wt)).toBe('MAIN_CACHE')
    })

    it('seeds a nested project with a custom distDir from the newest sibling, through an alias', () => {
      const projectRel = path.join('apps', 'web')
      const distRel = path.join('build', 'out')
      const versionDirIn = (wtRoot: string) =>
        path.join(wtRoot, projectRel, distRel, 'cache', 'turbopack', VERSION)

      const wt = path.join(root, 'wt')
      git(main, 'worktree', 'add', '-q', wt)
      const sibling = path.join(root, 'sibling')
      git(main, 'worktree', 'add', '-q', sibling)
      writeCacheAt(versionDirIn(main), 'MAIN_NESTED', '2025-01-01T00:00:03Z')
      writeCacheAt(
        versionDirIn(sibling),
        'SIBLING_NESTED',
        '2025-01-01T00:00:09Z'
      )
      fs.mkdirSync(path.join(wt, projectRel), { recursive: true })

      const alias = aliasOf(wt)
      const projectDir = path.join(alias, projectRel)
      seedWithoutProbingSelf(
        projectDir,
        path.join(projectDir, distRel),
        versionDirIn(wt)
      )
      expect(
        fs.readFileSync(path.join(versionDirIn(wt), '00000001.sst'), 'utf8')
      ).toBe('SIBLING_NESTED')
    })

    it('computes isChild by path segments on canonical paths', () => {
      // `main-wt` starts with the string `main` but isn't inside it.
      const sibling = path.join(root, 'main-wt')
      git(main, 'worktree', 'add', '-q', sibling)
      expect(getGitWorktreeInfo(sibling)).toMatchObject({ isChild: false })
      const nested = path.join(main, 'nested-wt')
      git(main, 'worktree', 'add', '-q', nested)
      expect(getGitWorktreeInfo(nested)).toMatchObject({ isChild: true })
      // Reached through an alias that lives outside the main checkout.
      expect(getGitWorktreeInfo(aliasOf(nested))).toMatchObject({
        mainRepoRoot: main,
        isChild: true,
      })
    })

    // Windows 8.3 short names, as on GitHub's Windows runners, where the tmpdir
    // is `C:\Users\RUNNER~1\...` while git records the long path.
    const shortTmp =
      process.platform === 'win32' ? fs.realpathSync(os.tmpdir()) : undefined
    const longTmp =
      process.platform === 'win32'
        ? fs.realpathSync.native(os.tmpdir())
        : undefined
    const describeShortNames =
      shortTmp && longTmp && shortTmp !== longTmp ? describe : describe.skip

    describeShortNames('Windows 8.3 short names', () => {
      it('seeds a worktree reached through its short path without probing itself', () => {
        const wt = path.join(root, 'wt')
        git(main, 'worktree', 'add', '-q', wt)
        expect(wt.startsWith(longTmp!)).toBe(true)
        const short = shortTmp! + wt.slice(longTmp!.length)
        expect(short).not.toBe(wt)
        expect(isSameDirectory(short, wt)).toBe(true)
        expect(getGitWorktreeInfo(short)).toMatchObject({
          worktreeRoot: short,
          mainRepoRoot: main,
          isChild: false,
        })
        seedWithoutProbingSelf(short, path.join(short, '.next'), cacheDir(wt))
        expect(readSeeded(wt)).toBe('MAIN_CACHE')
      })
    })
  })

  it('does not throw when seeding and cleaning up the temp dir both fail', () => {
    const wt = path.join(root, 'wt')
    git(main, 'worktree', 'add', '-q', wt)

    let linkFailed = false
    jest.spyOn(fs, 'linkSync').mockImplementation(() => {
      linkFailed = true
      throw new Error('link failed')
    })
    const realRmSync = fs.rmSync
    jest.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      // Only fail the cleanup after the copy failed, not the pre-seed reset.
      if (linkFailed && String(target).endsWith('.seeding')) {
        throw new Error('cleanup failed')
      }
      return realRmSync(target, options)
    })

    expect(() => seed(wt)).not.toThrow()
    expect(linkFailed).toBe(true)
    expect(Log.warn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to seed Turbopack cache'),
      expect.objectContaining({ message: 'link failed' })
    )
    expect(readSeeded(wt)).toBeUndefined()
  })
})
