import type { Dirent } from 'node:fs'
import * as fs from 'node:fs'
import { join, sep } from 'node:path'
import isError from './is-error'
import { wait } from './wait'

// We use an exponential backoff. See the unit test for example values.
//
// - Node's `fs` module uses a linear backoff, starting with 100ms.
// - Rust tries 64 times with only a `thread::yield_now` in between.
//
// We want something more aggressive, as `recursiveDelete` is in the critical
// path of `next dev` and `next build` startup.
const INITIAL_RETRY_MS = 8
const MAX_RETRY_MS = 64
const MAX_RETRIES = 6

/**
 * Used in unit test.
 * @ignore
 */
export function calcBackoffMs(attempt: number): number {
  return Math.min(INITIAL_RETRY_MS * Math.pow(2, attempt), MAX_RETRY_MS)
}

function unlinkPath(
  p: string,
  isDir = false,
  attempt = 0
): Promise<void> | void {
  try {
    if (isDir) {
      fs.rmdirSync(p)
    } else {
      fs.unlinkSync(p)
    }
  } catch (e) {
    const code = isError(e) && e.code
    if (
      (code === 'EBUSY' ||
        code === 'ENOTEMPTY' ||
        code === 'EPERM' ||
        code === 'EMFILE') &&
      attempt < MAX_RETRIES
    ) {
      // retrying is unlikely to succeed on POSIX platforms, but Windows can
      // fail due to temporarily-open files
      return (async () => {
        await wait(calcBackoffMs(attempt))
        return unlinkPath(p, isDir, attempt + 1)
      })()
    }

    if (code === 'ENOENT') {
      return
    }

    throw e
  }
}

/**
 * Since Node.js 23, `fs.rmSync` is implemented natively and deletes a large
 * tree noticeably faster than walking it in JavaScript (fewer JS<->C++
 * round-trips, `unlinkat` relative to an open directory). On older versions it
 * is a JavaScript port of rimraf that issues an extra `lstat` per entry and is
 * slower than our own walk, so only use it where it is native.
 *
 * Windows keeps the per-entry walk below, which retries each entry on its own
 * when a file is temporarily locked.
 */
const canUseNativeRmSync =
  process.platform !== 'win32' &&
  Number(process.versions.node.split('.')[0]) >= 23

/**
 * Tries to delete the directory `p` and everything in it with one native
 * `fs.rmSync` call.
 *
 * @returns whether `p` is gone. When it isn't, the caller walks the directory
 * entry by entry instead, which handles errors like before: it retries
 * temporary failures with our backoff, ignores missing entries, and throws
 * everything else.
 */
function tryRemoveTreeNatively(p: string): boolean {
  try {
    // No `maxRetries`: the native implementation retries without waiting.
    fs.rmSync(p, { recursive: true, force: true })
  } catch {
    // Don't inspect the error: the native implementation reports some errors
    // (e.g. `EBUSY`, `EMFILE`) as an unknown error without a `code`.
    return false
  }
  // The native implementation can report success without having deleted
  // everything, e.g. when another process deleted an entry concurrently.
  return fs.lstatSync(p, { throwIfNoEntry: false }) === undefined
}

const FUTURE_MTIME_TOLERANCE_MS = 60 * 60 * 1000

/** Returns whether `p`'s own mtime falls outside the retained time range. */
function isStale(
  p: string,
  staleBefore: number,
  futureMtimeThreshold: number
): boolean {
  try {
    // lstat, not stat: a symlink is deleted based on its own age, not its
    // target's.
    const mtimeMs = fs.lstatSync(p).mtimeMs
    return mtimeMs <= staleBefore || mtimeMs > futureMtimeThreshold
  } catch (e) {
    if (isError(e) && e.code === 'ENOENT') {
      return false
    }
    throw e
  }
}

/**
 * Recursively delete directory contents.
 *
 * This is used when cleaning the `distDir`, and is part of the critical path
 * for starting the server, so we use synchronous file IO, as we're always
 * blocked on it anyways.
 *
 * Despite using sync IO, the function signature is still `async` because we
 * asynchronously perform retries.
 */
export async function recursiveDeleteSyncWithAsyncRetries(
  /** Directory to delete the contents of */
  dir: string,
  /** Exclude based on relative file path */
  exclude?: ReadonlySet<string>,
  /**
   * Only delete files whose mtime is at least this old. Directories are
   * removed once empty.
   */
  maxAgeMs?: number,
  options?: {
    /**
     * Delete each subdirectory that contains no excluded path with a single
     * native `fs.rmSync` call instead of walking it entry by entry. Not used
     * together with `maxAgeMs`, which needs to look at every file, or on
     * platforms where `fs.rmSync` is not faster (see `canUseNativeRmSync`).
     *
     * Also waits for every pending deletion and retry before rejecting with an
     * error, so nothing is still being deleted once the promise settles.
     */
    removeWholeSubtrees?: boolean
  }
): Promise<void> {
  const now = Date.now()
  const removeWholeSubtrees = !!options?.removeWholeSubtrees
  await deleteContents(dir, {
    exclude,
    staleBefore: maxAgeMs === undefined ? undefined : now - maxAgeMs,
    futureMtimeThreshold: now + FUTURE_MTIME_TOLERANCE_MS,
    useNativeRmSync:
      removeWholeSubtrees && maxAgeMs === undefined && canUseNativeRmSync,
    settleAll: removeWholeSubtrees,
  })
}

/** Whether `relativePath` or anything below it is excluded. */
function containsExcludedPath(
  exclude: ReadonlySet<string> | undefined,
  relativePath: string
): boolean {
  if (!exclude) {
    return false
  }
  // Exclude entries are relative paths built with `path.join`, so they use the
  // platform separator.
  const prefix = relativePath + sep
  for (const excluded of exclude) {
    if (excluded === relativePath || excluded.startsWith(prefix)) {
      return true
    }
  }
  return false
}

/** @returns whether anything was kept. */
async function deleteContents(
  dir: string,
  {
    exclude,
    staleBefore,
    futureMtimeThreshold,
    useNativeRmSync,
    settleAll,
    previousPath,
  }: {
    exclude: ReadonlySet<string> | undefined
    staleBefore: number | undefined
    futureMtimeThreshold: number
    useNativeRmSync: boolean
    /** Wait for every deletion to settle before rejecting with an error */
    settleAll: boolean
    /** Relative path to the directory being deleted, used for exclude */
    previousPath?: string
  }
): Promise<boolean> {
  let result
  try {
    result = fs.readdirSync(dir, { withFileTypes: true })
  } catch (e) {
    if (isError(e) && e.code === 'ENOENT') {
      return false
    }
    throw e
  }

  let keptAnything = false

  await waitForDeletions(
    result.map(async (part: Dirent) => {
      const absolutePath = join(dir, part.name)
      const pp = join(previousPath ?? '', part.name)

      if (exclude?.has(pp)) {
        keptAnything = true
        return
      }

      // Note: readdir does not follow symbolic links, that's good: we want to
      // delete the links and not the destination.
      const isDirectory = part.isDirectory()
      if (isDirectory) {
        if (
          useNativeRmSync &&
          !containsExcludedPath(exclude, pp) &&
          tryRemoveTreeNatively(absolutePath)
        ) {
          return
        }
        if (
          await deleteContents(absolutePath, {
            exclude,
            staleBefore,
            futureMtimeThreshold,
            useNativeRmSync,
            settleAll,
            previousPath: pp,
          })
        ) {
          keptAnything = true
          return
        }
      } else if (
        staleBefore !== undefined &&
        !isStale(absolutePath, staleBefore, futureMtimeThreshold)
      ) {
        keptAnything = true
        return
      }

      return unlinkPath(absolutePath, isDirectory)
    }),
    settleAll
  )
  return keptAnything
}

/**
 * Waits for all `deletions`. With `settleAll`, waits for every deletion to
 * settle before rejecting with the first error, so that nothing is still being
 * deleted (or retried) once this returns.
 */
async function waitForDeletions(
  deletions: Promise<unknown>[],
  settleAll: boolean
): Promise<void> {
  if (!settleAll) {
    await Promise.all(deletions)
    return
  }
  for (const settled of await Promise.allSettled(deletions)) {
    if (settled.status === 'rejected') {
      throw settled.reason
    }
  }
}

/**
 * Directory in `dir` that the contents to delete are moved into, so they can
 * be deleted in the background. Also holds leftovers from interrupted runs.
 */
export const BACKGROUND_DELETION_DIR = '_for_deletion_'

export type BackgroundDeletion = {
  /** Path of the directory being deleted in the background. */
  path: string
  /**
   * Waits for the background deletion to finish. Never rejects: resolves with
   * the error if the deletion failed, in which case the next call to
   * `recursiveDeleteInBackground` retries it.
   */
  wait(): Promise<unknown>
}

/**
 * Like `recursiveDeleteSyncWithAsyncRetries` with `removeWholeSubtrees`, but
 * returns before most of the deletion happened: each directory in `dir` that
 * contains no excluded path is moved (renamed) into `BACKGROUND_DELETION_DIR`,
 * which is then deleted on a worker thread. Everything else, including
 * directories that could not be moved, is deleted before this returns.
 *
 * The caller must not use `BACKGROUND_DELETION_DIR` and must `wait()` for the
 * background deletion before anything enumerates `dir`.
 */
export async function recursiveDeleteInBackground(
  /** Directory to delete the contents of */
  dir: string,
  /** Exclude based on relative file path */
  exclude: ReadonlySet<string> = new Set(),
  /** @internal Used in unit tests to replace the worker thread. */
  removeInBackground: (path: string) => Promise<void> = removeOnWorkerThread
): Promise<BackgroundDeletion> {
  const stagingDir = join(dir, BACKGROUND_DELETION_DIR)

  // Excluded paths are never deleted, so the staging directory can't be used.
  if (containsExcludedPath(exclude, BACKGROUND_DELETION_DIR)) {
    await recursiveDeleteSyncWithAsyncRetries(dir, exclude, undefined, {
      removeWholeSubtrees: true,
    })
    return { path: stagingDir, wait: async () => undefined }
  }

  let entries: Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch (e) {
    if (isError(e) && e.code === 'ENOENT') {
      return { path: stagingDir, wait: async () => undefined }
    }
    throw e
  }

  const batchDir = createBatchDir(stagingDir)
  if (batchDir) {
    for (const entry of entries) {
      if (
        entry.name === BACKGROUND_DELETION_DIR ||
        // Not followed: a symlink is deleted in place below.
        !entry.isDirectory() ||
        containsExcludedPath(exclude, entry.name)
      ) {
        continue
      }
      try {
        fs.renameSync(join(dir, entry.name), join(batchDir, entry.name))
      } catch {
        // E.g. a file in it is open on Windows. Deleted in place below.
      }
    }
  }

  // Delete the rest in place, like before. Without a batch directory, that
  // includes leftovers in the staging directory.
  await recursiveDeleteSyncWithAsyncRetries(
    dir,
    batchDir ? new Set([...exclude, BACKGROUND_DELETION_DIR]) : exclude,
    undefined,
    { removeWholeSubtrees: true }
  )

  if (!batchDir) {
    return { path: stagingDir, wait: async () => undefined }
  }
  // Deletes this batch and anything left over from interrupted runs.
  const deletion = removeInBackground(stagingDir).then(
    () => undefined,
    (err: unknown) => err ?? new Error('Background deletion failed')
  )
  return { path: stagingDir, wait: () => deletion }
}

/**
 * Prepares `stagingDir` and creates a new, empty batch directory in it.
 *
 * @returns the batch directory, or `undefined` if it couldn't be created.
 */
function createBatchDir(stagingDir: string): string | undefined {
  try {
    // lstat, not stat: a symlink is not used, even if it points to a directory.
    const stats = fs.lstatSync(stagingDir, { throwIfNoEntry: false })
    if (stats && !stats.isDirectory()) {
      // Remove the file or the link itself, never what a link points to.
      try {
        fs.unlinkSync(stagingDir)
      } catch (e) {
        // A directory symlink or junction on Windows.
        if (isError(e) && (e.code === 'EPERM' || e.code === 'EISDIR')) {
          fs.rmdirSync(stagingDir)
        } else {
          throw e
        }
      }
    }
    if (!stats || !stats.isDirectory()) {
      fs.mkdirSync(stagingDir)
    }
    const batchDir = join(
      stagingDir,
      `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
    )
    fs.mkdirSync(batchDir)
    return batchDir
  } catch {
    // Everything is deleted in place instead.
    return undefined
  }
}

function removeOnWorkerThread(path: string): Promise<void> {
  // Required lazily, as this is only used by `next build`.
  const { Worker } =
    require('node:worker_threads') as typeof import('node:worker_threads')
  return new Promise((resolve, reject) => {
    // A worker thread keeps the deletion off the main thread and the libuv
    // thread pool, which the build uses for its own file IO.
    const worker = new Worker(
      `const fs = require('node:fs')
const { workerData } = require('node:worker_threads')
for (let attempt = 0; ; attempt++) {
  fs.rmSync(workerData.path, {
    recursive: true,
    force: true,
    maxRetries: workerData.maxRetries,
    retryDelay: workerData.retryDelay,
  })
  // The native implementation can report success without having deleted
  // everything, e.g. when another process deleted an entry concurrently.
  if (!fs.lstatSync(workerData.path, { throwIfNoEntry: false })) break
  if (attempt >= workerData.maxRetries) {
    throw new Error('Could not delete ' + workerData.path)
  }
}`,
      {
        eval: true,
        workerData: {
          path,
          maxRetries: MAX_RETRIES,
          retryDelay: INITIAL_RETRY_MS,
        },
      }
    )
    // Settle once the worker has exited, also when it failed.
    let error: unknown
    worker.once('error', (err) => {
      error = err
    })
    worker.once('exit', (code) => {
      if (error !== undefined) {
        reject(error)
      } else if (code !== 0) {
        reject(new Error(`Worker exited with code ${code}`))
      } else {
        resolve()
      }
    })
  })
}
