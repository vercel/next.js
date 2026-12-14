import fs from 'fs'
import path from 'path'
import * as Log from '../build/output/log'
import { getTurbopackCacheVersion } from '../build/swc'
import {
  getGitWorktreeInfo,
  isSameDirectory,
  listLinkedWorktreeRoots,
  type GitWorktreeInfo,
} from './git-worktree'

export function seedTurbopackCacheIfNeeded({
  projectDir,
  distDir,
}: {
  projectDir: string
  distDir: string
}): void {
  // This gets the version assuming that nothing is dirty.
  // If things are dirty, turbopack would write things
  // in a different location. There are other circumstances
  // as well. This only matters for people developing turbopack
  // see handle_db_versioning in turbotask backend for more details.
  const version = getTurbopackCacheVersion()
  if (!version) return

  let worktreeInfo: GitWorktreeInfo | undefined
  try {
    worktreeInfo = getGitWorktreeInfo(projectDir)
  } catch {
    // Unexpected fs errors (e.g. EACCES) - seeding is best-effort.
    return
  }
  if (!worktreeInfo) return

  const cacheDir = path.join(distDir, 'cache', 'turbopack')
  const targetVersionDir = path.join(cacheDir, version)
  if (dirHasEntries(targetVersionDir)) return

  let sourceVersionDir: string | undefined
  try {
    sourceVersionDir = findSeedSource(
      worktreeInfo,
      projectDir,
      distDir,
      version
    )
  } catch {
    return
  }
  if (!sourceVersionDir) return

  const tmpDir = `${targetVersionDir}.seeding`
  // Making sure we don't copy partial data if process interrupted
  // There is a potential race condition here
  // if someone wrote to the cache while we were seeding it
  // but with the immutable design and all that, I'm not super worried
  try {
    fs.mkdirSync(cacheDir, { recursive: true })
    fs.rmSync(tmpDir, { recursive: true, force: true })
    seedCacheDir(sourceVersionDir, tmpDir)
    fs.renameSync(tmpDir, targetVersionDir)
    Log.info(`Seeded Turbopack cache from ${sourceVersionDir}.`)
  } catch (err) {
    // Seeding is best-effort: a failed cleanup must not fail startup.
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
    Log.warn(
      `Failed to seed Turbopack cache from ${sourceVersionDir} to ${targetVersionDir}.`,
      err
    )
  }
}

function findSeedSource(
  worktreeInfo: GitWorktreeInfo,
  projectDir: string,
  distDir: string,
  version: string
): string | undefined {
  // `worktreeRoot` is derived from the cwd, like `projectDir` and `distDir`, so
  // these relative paths are in consistent coordinates.
  const projectRelToWorktree = path.relative(
    worktreeInfo.worktreeRoot,
    projectDir
  )
  const distRelToProject = path.relative(projectDir, distDir)

  // We are going to find the best candidate worktree
  // based on the most recently written cache directory.
  // We only look at our version

  let best: { versionDir: string; commitTimeMs: number } | undefined
  for (const root of [
    worktreeInfo.mainRepoRoot,
    ...listLinkedWorktreeRoots(worktreeInfo.mainRepoRoot),
  ]) {
    // Roots come from git metadata and may spell the current worktree
    // differently (e.g. a Windows 8.3 short path), so compare identity.
    if (isSameDirectory(root, worktreeInfo.worktreeRoot)) continue
    const versionDir = path.join(
      root,
      projectRelToWorktree,
      distRelToProject,
      'cache',
      'turbopack',
      version
    )
    const commitTimeMs = currentCommitTimeMs(versionDir)
    if (commitTimeMs === undefined) continue
    if (!best || commitTimeMs > best.commitTimeMs) {
      best = { versionDir, commitTimeMs }
    }
  }
  return best?.versionDir
}

// When the cache in `versionDir` was last committed to, in epoch milliseconds, or undefined if
// there is no usable cache there. Read from the `commit_time` the persistence layer records in
// CURRENT.
function currentCommitTimeMs(versionDir: string): number | undefined {
  let commitTime
  try {
    commitTime = JSON.parse(
      fs.readFileSync(path.join(versionDir, 'CURRENT'), 'utf8')
    ).commit_time
  } catch {
    // missing, unreadable, or not valid JSON - treat it as not a seed candidate
    return undefined
  }
  if (typeof commitTime !== 'string') return undefined
  const parsed = Date.parse(commitTime)
  return Number.isNaN(parsed) ? undefined : parsed
}

function dirHasEntries(dir: string): boolean {
  try {
    return fs.readdirSync(dir).length > 0
  } catch {
    return false
  }
}

const IMMUTABLE_CACHE_FILE = /\.(sst|blob|meta|del)$/

function seedCacheDir(src: string, dst: string): void {
  const stat = fs.lstatSync(src)
  if (stat.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true })
    for (const name of fs.readdirSync(src)) {
      seedCacheDir(path.join(src, name), path.join(dst, name))
    }
  } else if (IMMUTABLE_CACHE_FILE.test(src)) {
    fs.linkSync(src, dst)
  } else {
    // Mutable/unknown (CURRENT, LOG, …) - copy so it gets its own inode.
    fs.copyFileSync(src, dst)
  }
}
