import { mkdir, mkdtemp, realpath, rm, writeFile } from 'fs/promises'
import * as os from 'os'
import { join } from 'path'
import { getGitWorktreeInfo, listLinkedWorktreeRoots } from './git-worktree'

const temporaryDirectories: string[] = []

async function temporaryDirectory() {
  const directory = await mkdtemp(join(os.tmpdir(), 'next-git-worktree-'))
  temporaryDirectories.push(directory)
  return realpath(directory)
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true }))
  )
})

describe('getGitWorktreeInfo', () => {
  it('resolves relative gitdir paths relative to the worktree root', async () => {
    const directory = await temporaryDirectory()
    const mainRepoRoot = join(directory, 'app')
    const worktreeRoot = join(directory, 'app-wt')
    await mkdir(join(mainRepoRoot, '.git', 'worktrees', 'app-wt'), {
      recursive: true,
    })
    await mkdir(worktreeRoot, { recursive: true })
    await writeFile(
      join(worktreeRoot, '.git'),
      'gitdir: ../app/.git/worktrees/app-wt\n'
    )

    expect(getGitWorktreeInfo(worktreeRoot)).toEqual({
      worktreeRoot,
      mainRepoRoot,
      isChild: false,
    })
  })

  it('resolves absolute gitdir paths', async () => {
    const directory = await temporaryDirectory()
    const mainRepoRoot = join(directory, 'app')
    const worktreeRoot = join(directory, 'other-wt')
    const gitdir = join(mainRepoRoot, '.git', 'worktrees', 'other-wt')
    await mkdir(gitdir, { recursive: true })
    await mkdir(worktreeRoot, { recursive: true })
    await writeFile(join(worktreeRoot, '.git'), `gitdir: ${gitdir}\n`)

    expect(getGitWorktreeInfo(worktreeRoot)).toEqual({
      worktreeRoot,
      mainRepoRoot,
      isChild: false,
    })
  })

  it('does not treat a sibling directory with a matching prefix as a child', async () => {
    const directory = await temporaryDirectory()
    const mainRepoRoot = join(directory, 'app')
    const worktreeRoot = join(directory, 'app-worktree')
    const gitdir = join(mainRepoRoot, '.git', 'worktrees', 'app-worktree')
    await mkdir(gitdir, { recursive: true })
    await mkdir(worktreeRoot, { recursive: true })
    await writeFile(join(worktreeRoot, '.git'), `gitdir: ${gitdir}\n`)

    expect(getGitWorktreeInfo(worktreeRoot)).toEqual({
      worktreeRoot,
      mainRepoRoot,
      isChild: false,
    })
  })

  it('detects a worktree nested inside the main repository', async () => {
    const directory = await temporaryDirectory()
    const mainRepoRoot = join(directory, 'app')
    const worktreeRoot = join(mainRepoRoot, '.worktrees', 'feature')
    const gitdir = join(mainRepoRoot, '.git', 'worktrees', 'feature')
    await mkdir(gitdir, { recursive: true })
    await mkdir(worktreeRoot, { recursive: true })
    await writeFile(
      join(worktreeRoot, '.git'),
      'gitdir: ../../.git/worktrees/feature\n'
    )

    expect(getGitWorktreeInfo(worktreeRoot)).toEqual({
      worktreeRoot,
      mainRepoRoot,
      isChild: true,
    })
  })

  it('returns undefined for submodule .git files', async () => {
    const directory = await temporaryDirectory()
    const superRoot = join(directory, 'super')
    const submoduleRoot = join(superRoot, 'sub')
    await mkdir(join(superRoot, '.git', 'modules', 'sub'), {
      recursive: true,
    })
    await mkdir(submoduleRoot, { recursive: true })
    await writeFile(
      join(submoduleRoot, '.git'),
      'gitdir: ../.git/modules/sub\n'
    )

    expect(getGitWorktreeInfo(submoduleRoot)).toBeUndefined()
  })
})

describe('listLinkedWorktreeRoots', () => {
  it('resolves both relative and absolute admin gitdir files', async () => {
    const directory = await temporaryDirectory()
    const mainRepoRoot = join(directory, 'app')
    const relativeWt = join(directory, 'app-rel-wt')
    const absoluteWt = join(directory, 'app-abs-wt')

    await mkdir(join(mainRepoRoot, '.git', 'worktrees', 'app-rel-wt'), {
      recursive: true,
    })
    await mkdir(join(mainRepoRoot, '.git', 'worktrees', 'app-abs-wt'), {
      recursive: true,
    })
    await writeFile(
      join(mainRepoRoot, '.git', 'worktrees', 'app-rel-wt', 'gitdir'),
      '../../../../app-rel-wt/.git\n'
    )
    await writeFile(
      join(mainRepoRoot, '.git', 'worktrees', 'app-abs-wt', 'gitdir'),
      `${join(absoluteWt, '.git')}\n`
    )

    expect(listLinkedWorktreeRoots(mainRepoRoot).sort()).toEqual(
      [absoluteWt, relativeWt].sort()
    )
  })
})
