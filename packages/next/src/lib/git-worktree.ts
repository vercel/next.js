import { readFileSync, readdirSync, statSync } from 'fs'
import { basename, dirname, join, resolve } from 'path'

// Detects linked worktrees from the files git writes, without spawning git.
// References for the layouts handled here:
// - `.git` files, `commondir`, `modules/` and `worktrees/<id>/gitdir`:
//   https://git-scm.com/docs/gitrepository-layout
// - How linked worktrees point at the main repository:
//   https://git-scm.com/docs/git-worktree#_details
// - Submodule git dirs under `.git/modules/<name>`:
//   https://git-scm.com/docs/gitsubmodules
// - Config file syntax (`core.bare`, `core.worktree`):
//   https://git-scm.com/docs/git-config#_syntax

const GIT_FALSE_VALUES = new Set(['false', 'no', 'off', '0'])

// Conservatively checks a main repository's git config: any `worktree` key,
// or a `bare` key that isn't one of git's false spellings, disqualifies it.
// This isn't section-aware, so it can only err towards not seeding.
function isMainCheckoutConfig(config: string): boolean {
  for (const rawLine of config.split(/\r?\n/)) {
    // Drop comments, and any section header, since git also accepts a key on
    // the header's line (e.g. `[core] bare = true`).
    const line = rawLine
      .replace(/[;#].*$/, '')
      .replace(/^\s*(?:\[[^\]]*\]\s*)*/, '')
    const match = line.match(/^\s*(worktree|bare)\b\s*(?:=(.*))?$/i)
    if (!match) continue
    if (match[1].toLowerCase() === 'worktree') return false
    // A bare key without a value means true.
    const value = (match[2] ?? 'true')
      .trim()
      .replace(/^"(.*)"$/, '$1')
      .toLowerCase()
    if (!GIT_FALSE_VALUES.has(value)) return false
  }
  return true
}

function getGitProjectRoot(dotGitFile: string): string | undefined {
  try {
    const gitWorktreePath = readFileSync(dotGitFile, 'utf8').match(
      /^gitdir:\s*(.+?)\s*$/m
    )
    if (!gitWorktreePath) return undefined
    // A relative gitdir (e.g. `git worktree add --relative-paths`) is relative
    // to the directory containing the `.git` file.
    const gitDir = resolve(dirname(dotGitFile), gitWorktreePath[1])
    // Only linked worktrees have a `commondir` file pointing at the main
    // repository's git dir. A submodule's git dir
    // (`<superproject>/.git/modules/<name>`) has none, so submodules are not
    // treated as worktrees.
    const commonDir = resolve(
      gitDir,
      readFileSync(join(gitDir, 'commondir'), 'utf8').trim()
    )
    // Only support main repositories whose git dir is `<project>/.git`. This
    // excludes worktrees of submodules, whose common dir lives under the
    // superproject's `.git/modules/<name>`.
    if (basename(commonDir) !== '.git') return undefined
    // With `core.worktree` set, the main working tree is not the parent of the
    // git dir (this is also how a submodule's git dir looks), and a bare
    // repository has no main working tree at all.
    const config = readFileSync(join(commonDir, 'config'), 'utf8')
    if (!isMainCheckoutConfig(config)) return undefined
    return dirname(commonDir)
  } catch {
    return undefined
  }
}

export interface GitWorktreeInfo {
  worktreeRoot: string
  mainRepoRoot: string
  isChild: boolean
}

// Finds the nearest `.git` entry (file or directory) at or above `cwd`, so a
// nested repository's own `.git` directory stops the search instead of being
// skipped in favor of an outer worktree's `.git` file.
function findNearestDotGitFile(cwd: string): string | undefined {
  let dir = resolve(cwd)
  while (true) {
    const candidate = join(dir, '.git')
    const stat = statSync(candidate, { throwIfNoEntry: false })
    if (stat) return stat.isFile() ? candidate : undefined
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

export function getGitWorktreeInfo(cwd: string): GitWorktreeInfo | undefined {
  const found = findNearestDotGitFile(cwd)
  if (!found) return undefined

  const projectRoot = getGitProjectRoot(found)
  if (!projectRoot) return undefined

  return {
    worktreeRoot: dirname(found),
    mainRepoRoot: projectRoot,
    isChild: dirname(found).startsWith(projectRoot),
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
      const entryDir = join(worktreesDir, name)
      const gitdir = readFileSync(join(entryDir, 'gitdir'), 'utf8').trim()
      // May be relative to the entry dir with `--relative-paths`.
      if (gitdir) roots.push(dirname(resolve(entryDir, gitdir)))
    } catch {}
  }
  return roots
}
