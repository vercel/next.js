import { readFileSync, readdirSync } from 'fs'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'path'
import findUp from 'next/dist/compiled/find-up'

function getGitProjectRoot(dotGitFile: string): string | undefined {
  try {
    const gitWorktreePath = readFileSync(dotGitFile, 'utf8').match(
      /^gitdir:\s*(.+?)\s*$/m
    )
    if (!gitWorktreePath) return undefined
    const resolvedGitDir = resolve(dirname(dotGitFile), gitWorktreePath[1])
    // The format here is <project>/.git/worktrees/<name>
    // Ignore other .git file targets such as submodules (<project>/.git/modules/<name>).
    const worktreesDir = dirname(resolvedGitDir)
    const dotGitDir = dirname(worktreesDir)
    if (
      basename(worktreesDir) !== 'worktrees' ||
      basename(dotGitDir) !== '.git'
    ) {
      return undefined
    }
    return dirname(dotGitDir)
  } catch {
    return undefined
  }
}

export interface GitWorktreeInfo {
  worktreeRoot: string
  mainRepoRoot: string
  isChild: boolean
}

export function getGitWorktreeInfo(cwd: string): GitWorktreeInfo | undefined {
  const found = findUp.sync('.git', { cwd, type: 'file' })
  if (!found) return undefined

  const projectRoot = getGitProjectRoot(found)
  if (!projectRoot) return undefined

  const worktreeRoot = dirname(found)
  const rel = relative(projectRoot, worktreeRoot)

  return {
    worktreeRoot,
    mainRepoRoot: projectRoot,
    isChild:
      rel !== '' &&
      rel !== '..' &&
      !rel.startsWith(`..${sep}`) &&
      !isAbsolute(rel),
  }
}

export function listLinkedWorktreeRoots(mainRepoRoot: string): string[] {
  const worktreesDir = join(mainRepoRoot, '.git', 'worktrees')
  let names: string[]
  try {
    names = readdirSync(worktreesDir)
  } catch {
    return []
  }

  const roots: string[] = []
  for (const name of names) {
    try {
      const gitdir = readFileSync(
        join(worktreesDir, name, 'gitdir'),
        'utf8'
      ).trim()
      if (gitdir) roots.push(dirname(resolve(worktreesDir, name, gitdir)))
    } catch {}
  }
  return roots
}
