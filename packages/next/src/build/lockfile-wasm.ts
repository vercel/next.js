import { spawnSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'

import type { Binding, Lockfile, LockfileError } from './swc/types'

/**
 * The WASM bindings can't lock files, so this takes the lock from JavaScript.
 *
 * It must stay compatible with `crates/next-napi-bindings/src/lockfile.rs`:
 * both take the same OS lock on the same file, so a process using native
 * bindings and one using WASM bindings exclude each other. The operating system
 * releases the lock when the process dies.
 */

// Node.js passes these flags through to the OS or libuv, but does not expose
// them in `fs.constants`.
const DARWIN_O_EXLOCK = 0x20
const WINDOWS_UV_FS_O_EXLOCK = 0x10000000

const { O_CREAT, O_NONBLOCK, O_RDWR } = fs.constants

interface WasmLockfile extends Lockfile {
  /**
   * The file descriptors that hold the lock, in the order to close them. The
   * last one is the lock file. Empty once unlocked.
   */
  fds: number[]
}

type LockResult =
  | { type: 'locked'; fds: number[] }
  | { type: 'wouldBlock' }
  | { type: 'error'; error: LockfileError }

/** Replaces the functions of the same name in the native bindings. */
export const wasmLockfileBindings: Pick<
  Binding,
  'lockfileTryAcquireSync' | 'lockfileUnlock' | 'lockfileUnlockSync'
> = {
  lockfileTryAcquireSync: tryAcquire,
  async lockfileUnlock(lockfile: WasmLockfile) {
    unlock(lockfile)
  },
  lockfileUnlockSync: unlock,
}

function tryAcquire(
  lockfilePath: string,
  content?: string | null
): ReturnType<Binding['lockfileTryAcquireSync']> {
  let result: LockResult
  try {
    result = lock(lockfilePath)
  } catch (error) {
    return { type: 'error', error: toLockfileError(error) }
  }
  if (result.type !== 'locked') return result

  const { fds } = result
  const lockfileFd = fds[fds.length - 1]
  try {
    fs.ftruncateSync(lockfileFd, 0)
    if (content) fs.writeFileSync(lockfileFd, content)
  } catch (error) {
    closeAll(fds)
    return { type: 'error', error: toLockfileError(error) }
  }

  const lockfile: WasmLockfile = { __napiType: 'Lockfile', fds }
  return { type: 'acquired', lockfile }
}

function unlock(lockfile: WasmLockfile): void {
  const { fds } = lockfile
  if (fds.length === 0) return
  lockfile.fds = []
  // Empty the file instead of deleting it. If it was deleted, a process that
  // already opened it could lock the deleted file while another process locks a
  // new one.
  try {
    fs.ftruncateSync(fds[fds.length - 1], 0)
  } catch {
    // Stale content is harmless, the lock itself decides who may run.
  }
  closeAll(fds)
}

function lock(lockfilePath: string): LockResult {
  // WebContainers report `linux`, but have no OS locks.
  if (process.versions.webcontainer) {
    return unsupported('WebContainers do not support file locks')
  }
  if (process.platform === 'linux') return lockPosix(lockfilePath, lockLinux)
  if (process.platform === 'darwin') return lockPosix(lockfilePath, lockDarwin)
  if (process.platform === 'win32') return lockWindows(lockfilePath)
  return unsupported(
    `the WASM bindings do not support file locks on ${process.platform}`
  )
}

function lockPosix(
  lockfilePath: string,
  lockFile: (lockfilePath: string) => LockResult
): LockResult {
  const result = lockFile(lockfilePath)
  if (result.type !== 'locked') return result
  // The native bindings delete the file when they unlock it, which can happen
  // after we opened it. A lock on a deleted file doesn't exclude anyone, so
  // report it as contended to make the caller try again.
  let isCurrent = false
  try {
    isCurrent = isSameFile(result.fds[0], lockfilePath)
  } finally {
    if (!isCurrent) closeAll(result.fds)
  }
  return isCurrent ? result : { type: 'wouldBlock' }
}

/**
 * Node.js can't call `flock()`, so this runs the `flock` command on an inherited
 * file descriptor. The lock belongs to the open file, which the command shares
 * with this process, so it stays locked after the command exits.
 */
function lockLinux(lockfilePath: string): LockResult {
  // Don't truncate, another process may hold the lock.
  const fd = fs.openSync(lockfilePath, O_RDWR | O_CREAT, 0o666)
  let locked = false
  try {
    const { error, signal, status, stderr } = spawnSync(
      'flock',
      ['-n', '-x', '3'],
      {
        stdio: ['ignore', 'ignore', 'pipe', fd],
        encoding: 'utf8',
        // The error messages below must not be localized.
        env: { ...process.env, LC_ALL: 'C' },
      }
    )
    if (error) {
      const { code } = error as NodeJS.ErrnoException
      // Sandboxes can forbid running the command.
      if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM') {
        const reason =
          code === 'ENOENT'
            ? 'was not found'
            : `could not be executed (${code})`
        return unsupported(
          `the \`flock\` command ${reason}, so this directory is not protected from other Next.js processes`
        )
      }
      throw error
    }
    if (status === 0) {
      locked = true
      return { type: 'locked', fds: [fd] }
    }
    const message = stderr.trim()
    // BusyBox also uses exit code 1 for errors, but then prints a message.
    if (status === 1 && message === '') return { type: 'wouldBlock' }
    return {
      type: 'error',
      error: {
        message: `Failed to acquire lockfile at '${lockfilePath}': \`flock\` failed with ${signal ?? `exit code ${status}`}${message && `: ${message}`}`,
        transient: /no locks available/i.test(message),
        unsupported: /not supported|not implemented/i.test(message),
      },
    }
  } finally {
    if (!locked) fs.closeSync(fd)
  }
}

/** On macOS, `O_EXLOCK` atomically opens the file and takes a `flock()` lock. */
function lockDarwin(lockfilePath: string): LockResult {
  try {
    const fd = fs.openSync(
      lockfilePath,
      O_RDWR | O_CREAT | O_NONBLOCK | DARWIN_O_EXLOCK,
      0o666
    )
    return { type: 'locked', fds: [fd] }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EAGAIN') {
      return { type: 'wouldBlock' }
    }
    throw error
  }
}

/**
 * The native bindings deny other writers while they hold the lock file open, so
 * opening it for writing excludes them in both directions. Node.js always
 * allows other writers, so that alone doesn't exclude other WASM processes. A
 * second file that is opened without any sharing does.
 */
function lockWindows(lockfilePath: string): LockResult {
  // `cache` is kept when the build directory is cleaned.
  const guardPath = path.join(path.dirname(lockfilePath), 'cache', 'wasm-lock')
  let lockfileFd: number | undefined
  let guardFd: number | undefined
  try {
    // Open the lock file first, so that we never hold the guard while a process
    // with native bindings is running. Don't truncate, a process with WASM
    // bindings may hold the lock.
    lockfileFd = fs.openSync(lockfilePath, O_RDWR | O_CREAT, 0o666)
    fs.mkdirSync(path.dirname(guardPath), { recursive: true })
    guardFd = fs.openSync(
      guardPath,
      O_RDWR | O_CREAT | WINDOWS_UV_FS_O_EXLOCK,
      0o666
    )
    return { type: 'locked', fds: [guardFd, lockfileFd] }
  } catch (error) {
    // libuv maps `ERROR_SHARING_VIOLATION` to `EBUSY`.
    if ((error as NodeJS.ErrnoException).code === 'EBUSY') {
      return { type: 'wouldBlock' }
    }
    throw error
  } finally {
    if (guardFd === undefined && lockfileFd !== undefined) {
      fs.closeSync(lockfileFd)
    }
  }
}

function isSameFile(fd: number, filePath: string): boolean {
  const opened = fs.fstatSync(fd, { bigint: true })
  const current = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false })
  return (
    current !== undefined &&
    current.ino === opened.ino &&
    current.dev === opened.dev
  )
}

function closeAll(fds: number[]): void {
  for (const fd of fds) {
    try {
      fs.closeSync(fd)
    } catch {
      // The operating system closes it when the process exits.
    }
  }
}

function unsupported(message: string): LockResult {
  return {
    type: 'error',
    error: { message, transient: false, unsupported: true },
  }
}

function toLockfileError(error: unknown): LockfileError {
  const { code, errno, message } = error as NodeJS.ErrnoException
  // libuv has no name for some of these, so compare the numbers. It negates
  // them, except on Windows, where it uses its own.
  const { EINTR, ENOLCK, ENOSYS, ENOTSUP, EOPNOTSUPP } = os.constants.errno
  const osError =
    process.platform !== 'win32' && errno !== undefined ? -errno : undefined
  return {
    message,
    transient:
      osError === EINTR ||
      osError === ENOLCK ||
      // Windows denies access to a deleted file until its last handle closes.
      // The native bindings delete the lock file when they unlock it.
      (process.platform === 'win32' && code === 'EPERM'),
    unsupported:
      osError === ENOSYS || osError === ENOTSUP || osError === EOPNOTSUPP,
  }
}
