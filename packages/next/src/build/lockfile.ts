import fs from 'fs'
import nodePath from 'path'
import createDebug from 'next/dist/compiled/debug'
import { bold, cyan } from '../lib/picocolors'
import * as Log from './output/log'
import { getBindingsSync } from './swc'

import type {
  Binding,
  Lockfile as NativeLockfile,
  LockfileError as NativeLockfileError,
} from './swc/types'

const debugLockfile = createDebug('next:lockfile')

const RETRY_DELAY_MS = 10
const MAX_RETRY_MS = 1000

class LockfileError extends Error {
  transient: boolean

  constructor(error: NativeLockfileError) {
    super(error.message)
    this.transient = error.transient
  }
}

/**
 * Information about a running dev server, stored inside the lock file itself.
 * This is a common pattern in Unix applications (e.g., storing PID in a lockfile).
 */
export interface DevServerInfo {
  pid: number
  port: number
  hostname: string
  appUrl: string
  startedAt: number
}

/**
 * Reads dev server info from a lockfile.
 * Returns undefined if the file doesn't exist or can't be parsed.
 *
 * Uses Node's fs.readFileSync which works on both Unix (with advisory flock)
 * and Windows (with FILE_SHARE_READ flag set by the lock holder).
 */
export function readLockfileContent(lockfilePath: string): string | undefined {
  try {
    return fs.readFileSync(lockfilePath, 'utf-8')
  } catch {
    return undefined
  }
}

/**
 * Parses dev server info from lockfile content.
 */
export function parseDevServerInfo(content: string): DevServerInfo | undefined {
  try {
    return JSON.parse(content) as DevServerInfo
  } catch {
    return undefined
  }
}

export interface TryAcquireOptions {
  /** Whether to unlock the file on process exit. Defaults to `true`. */
  unlockOnExit?: boolean
  /** Content to write to the lockfile (e.g., JSON with server info). */
  content?: string
}

export interface AcquireWithRetriesOrExitOptions extends TryAcquireOptions {
  /** Project directory, used for enhanced error messages. */
  projectDir?: string
  /** Relative dist directory path (e.g., '.next/dev'). */
  relativeDistDir?: string
}

/**
 * A cross-platform on-disk best-effort advisory exclusive lockfile
 * implementation.
 *
 * On Windows, this opens a file in write mode with the `FILE_SHARE_WRITE` flag
 * unset, so it still allows reading the lockfile. This avoids breaking tools
 * that read the contents of `.next`.
 *
 * On POSIX platforms, this uses `flock()` via `std::fs::File::try_lock`:
 * https://doc.rust-lang.org/std/fs/struct.File.html#method.try_lock
 *
 * On WASM, a dummy implementation is used which always "succeeds" in acquiring
 * the lock.
 *
 * This provides a more idiomatic wrapper around the lockfile APIs exposed on
 * the native bindings object.
 *
 * If this lock is not explicitly closed with `unlock`, we will:
 * - If `unlockOnExit` is set (the default), it will make a best-effort attempt
 *   to unlock the lockfile using `process.on('exit', ...)`. This is preferrable
 *   on Windows where it may take some time after process exit for the operating
 *   system to clean up locks that are not explicitly released by the process.
 * - If we fail to ever release the lockfile, the operating system will clean up
 *   the lock and file descriptor upon process exit.
 */
export class Lockfile {
  /**
   * The underlying `Lockfile` object returned by the native bindings.
   *
   * This can be `undefined` on WASM or when filesystem locking is unsupported.
   */
  private bindings: Binding
  private nativeLockfile: NativeLockfile | undefined
  private listener: NodeJS.ExitListener | undefined

  private constructor(
    bindings: Binding,
    nativeLockfile: NativeLockfile | undefined
  ) {
    this.bindings = bindings
    this.nativeLockfile = nativeLockfile
  }

  /**
   * Attempts to create or acquire an exclusive lockfile on disk. Lockfiles are
   * best-effort, depending on the platform.
   *
   * - If we fail to acquire the lock, we return `undefined`.
   * - If locking is unsupported, this returns a dummy `Lockfile` object.
   * - I/O failures throw an error with the lockfile path and filesystem error message.
   *
   * @param path - Path to the lock file
   */
  static tryAcquire(
    path: string,
    { unlockOnExit = true, content }: TryAcquireOptions = {}
  ): Lockfile | undefined {
    const bindings = getBindingsSync()
    if (bindings.isWasm) {
      Log.info(
        `Skipping creating a lockfile at ${cyan(path)} because we're using WASM bindings`
      )
      return new Lockfile(bindings, undefined)
    } else {
      const result = bindings.lockfileTryAcquireSync(path, content)
      if (result.type === 'error') {
        const error = new LockfileError(result.error)
        if (result.error.unsupported) {
          // Lockfiles can be acquired repeatedly (e.g. the types lock on
          // every dev type regeneration), so only warn once per lock path.
          Log.warnOnce(
            `Skipping creating a lockfile at ${cyan(path)} because filesystem locking is unsupported (${error.message}). Avoid running multiple Next.js processes with the same build directory.`
          )
          return new Lockfile(bindings, undefined)
        }
        throw error
      }
      if (result.type === 'acquired') {
        const jsLockfile = new Lockfile(bindings, result.lockfile)
        if (unlockOnExit) {
          const exitListener = () => {
            // Best-Effort: If we don't do this, the operating system will
            // release the lock for us. This gives an opportunity to delete the
            // unlocked lockfile (which is not otherwise deleted on POSIX).
            //
            // This must be synchronous because `process.on('exit', ...)` is
            // synchronous.
            jsLockfile.unlockSync()
          }
          process.on('exit', exitListener)
          jsLockfile.listener = exitListener
        }
        return jsLockfile
      } else {
        return undefined
      }
    }
  }

  /**
   * Attempts to create or acquire a lockfile using `Lockfile.tryAcquire`. If
   * that returns `undefined`, indicating that another process or caller has the
   * lockfile, then this will output an error message and exit the process with
   * a non-zero exit code.
   *
   * This also retries transient I/O failures, logging the final error before exiting.
   * This will retry a small number of times. This can be useful when running
   * processes in a loop, e.g. if cleanup isn't fully synchronous due to child
   * parent/processes.
   *
   * @param path - Path to the lock file
   * @param processName - Name of the process for error messages (e.g., 'next dev')
   */
  static async acquireWithRetriesOrExit(
    path: string,
    processName: string,
    {
      unlockOnExit = true,
      content,
      projectDir,
      relativeDistDir,
    }: AcquireWithRetriesOrExitOptions = {}
  ): Promise<Lockfile> {
    const startMs = Date.now()
    let lockfile
    let lastError: LockfileError | undefined
    while (Date.now() - startMs < MAX_RETRY_MS) {
      try {
        lockfile = Lockfile.tryAcquire(path, { unlockOnExit, content })
        lastError = undefined
      } catch (error) {
        if (!(error instanceof LockfileError) || !error.transient) throw error
        lastError = error
      }
      if (lockfile !== undefined) break
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
    }
    if (lockfile === undefined) {
      if (lastError !== undefined) {
        Log.error(`Unable to acquire the lockfile at ${cyan(path)}.`, lastError)
        process.exit(1)
      }
      const isDev = processName === 'next dev'

      if (isDev) {
        // For dev server, try to read server info from the lockfile itself
        const lockfileContent = readLockfileContent(path)
        const serverInfo = lockfileContent
          ? parseDevServerInfo(lockfileContent)
          : undefined

        if (serverInfo) {
          Log.error(`Another ${cyan(processName)} server is already running.`)
          console.error()
          console.error(`- Local:        ${cyan(serverInfo.appUrl)}`)
          console.error(`- PID:          ${serverInfo.pid}`)
          if (projectDir) {
            console.error(`- Dir:          ${projectDir}`)
          }
          if (relativeDistDir) {
            console.error(
              `- Log:          ${nodePath.join(relativeDistDir, 'logs', 'next-development.log')}`
            )
          }
          console.error()
          console.error(
            `You can access the existing server at ${cyan(serverInfo.appUrl)},`
          )
          // Use platform-appropriate kill command
          const killCommand =
            process.platform === 'win32'
              ? `taskkill /PID ${serverInfo.pid} /F`
              : `kill ${serverInfo.pid}`
          console.error(
            `or run ${cyan(killCommand)} to stop it and start a new one.`
          )
        } else {
          // Fallback when we can't read server info from the lockfile
          Log.error(
            `Another ${cyan(processName)} server is already running in this directory.`
          )
          console.error(`Stop the other server before starting a new one.`)
        }
      } else {
        // For build, show that a build is in progress
        Log.error(`Another ${cyan(processName)} process is already running.`)
        console.error()
        console.error(`  This could be:`)
        console.error(`  - A ${cyan('next build')} still in progress`)
        console.error(`  - A previous build that didn't exit cleanly`)
        console.error()
        Log.info(`${bold('Suggestion:')} Wait for the build to complete.`)
      }
      process.exit(1)
    }
    return lockfile
  }

  /**
   * Waits asynchronously for a lockfile that is expected to be held only
   * briefly by other processes (e.g. while they generate types). Unlike
   * `acquireWithRetriesOrExit`, this never exits the process:
   *
   * - Polls `tryAcquire` with async sleeps, so the event loop is not blocked.
   * - Logs `waitingMessage` once if the lock is still held after
   *   `warnAfterMs`.
   * - Throws once `timeoutMs` elapses without acquiring the lock while another
   *   process holds it. A lock held that long means that process is stuck.
   *   Pass `Infinity` to wait without a limit (e.g. in a long-running dev
   *   server).
   * - Retries transient I/O errors. If they persist for `timeoutMs` (at most
   *   30s) without the lock ever being held by another process, warns and
   *   returns `undefined`: e.g. NFS without a lock manager fails every attempt
   *   with ENOLCK, which the bindings report as transient.
   * - Returns `undefined` on other I/O errors, and the dummy `Lockfile` from
   *   `tryAcquire` when filesystem locking is unsupported. Callers must be safe
   *   to run without the lock.
   */
  static async acquireWithWait(
    path: string,
    {
      warnAfterMs = 5_000,
      timeoutMs = 30_000,
      pollMs = 50,
      waitingMessage,
    }: {
      warnAfterMs?: number
      timeoutMs?: number
      pollMs?: number
      waitingMessage: string
    }
  ): Promise<Lockfile | undefined> {
    const startMs = Date.now()
    // Persistent transient errors never prove that another process holds the
    // lock, so stop retrying them even when waiting without a timeout.
    const transientTimeoutMs = Math.min(timeoutMs, 30_000)
    let warned = false
    let heldByOtherProcess = false
    let lastTransientError: LockfileError | undefined
    if (getBindingsSync().isWasm) {
      // WASM bindings can't lock; run without it (and without the log
      // `tryAcquire` prints for every attempt).
      return undefined
    }
    while (true) {
      let lockfile
      try {
        lockfile = Lockfile.tryAcquire(path)
      } catch (e) {
        if (!(e instanceof LockfileError) || !e.transient) {
          debugLockfile(`Proceeding without lockfile ${path}: ${e}`)
          return undefined
        }
        debugLockfile(`Transient error acquiring lockfile ${path}: ${e}`)
        lastTransientError = e
      }
      if (lockfile !== undefined) {
        return lockfile
      }
      if (lastTransientError === undefined) {
        heldByOtherProcess = true
      }
      const elapsedMs = Date.now() - startMs
      if (heldByOtherProcess && elapsedMs >= timeoutMs) {
        throw new Error(
          `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for the lockfile at ${cyan(path)}. Another Next.js process using the same build directory appears to be stuck while holding it.`
        )
      }
      if (!heldByOtherProcess && elapsedMs >= transientTimeoutMs) {
        Log.warn(
          `Unable to acquire the lockfile at ${cyan(path)}, continuing without it.`,
          lastTransientError
        )
        return undefined
      }
      lastTransientError = undefined
      if (heldByOtherProcess && !warned && elapsedMs >= warnAfterMs) {
        warned = true
        Log.info(waitingMessage)
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs))
    }
  }

  /**
   * Releases the lockfile and closes the file descriptor.
   *
   * This never throws. If releasing the lock fails, the operating system
   * releases it when the file handle is closed during process exit, as it does
   * when this is not called.
   */
  async unlock(): Promise<void> {
    const { nativeLockfile, listener } = this
    try {
      if (nativeLockfile !== undefined) {
        await this.bindings.lockfileUnlock(nativeLockfile)
      }
    } catch {
      // The operating system releases the lock when the process exits.
    } finally {
      if (listener !== undefined) {
        process.off('exit', listener)
      }
    }
  }

  /**
   * A blocking version of `unlock`.
   */
  unlockSync(): void {
    const { nativeLockfile, listener } = this
    if (nativeLockfile !== undefined) {
      this.bindings.lockfileUnlockSync(nativeLockfile)
    }
    if (listener !== undefined) {
      process.off('exit', listener)
    }
  }
}
