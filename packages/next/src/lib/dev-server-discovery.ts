import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  parseDevServerInfo,
  readLockfileContent,
  type DevServerInfo,
} from '../build/lockfile'
import { loadDistDirForDevServer } from '../server/config'

const DEV_SERVER_DISCOVERY_TIMEOUT_MS = 1000
const DEV_SERVER_DISCOVERY_RETRY_MS = 50

/**
 * Hint written by `next dev` into a per-user temp directory so CLI tools can
 * locate the active `<distDir>/lock` without evaluating `next.config`.
 * Always cross-checked against the project's lockfile before use.
 */
export interface DevServerPointer {
  projectDir: string
  distDir: string
  pid: number
  startedAt: number
}

export interface DiscoveredDevServer {
  url: URL
  info: DevServerInfo
  distDir: string
  lockfilePath: string
  /** True when `next.config` had to be evaluated to locate the lockfile. */
  loadedConfig: boolean
}

export type DevServerDiscoveryResult =
  | { found: true; server: DiscoveredDevServer }
  | { found: false; lockfilePath: string; loadedConfig: boolean }

export function tryParseDevServerUrl(value: string): URL | undefined {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return undefined
  }
  return url
}

export function getDefaultDevServerPointerDir(): string {
  const suffix =
    typeof process.getuid === 'function' ? `-${process.getuid()}` : ''
  return path.join(os.tmpdir(), `next-dev-servers${suffix}`)
}

export function getDevServerPointerPath(
  projectDir: string,
  pointerDir: string = getDefaultDevServerPointerDir()
): string {
  const canonicalDir = canonicalizeProjectDir(projectDir)
  const hash = crypto.createHash('sha256').update(canonicalDir).digest('hex')
  return path.join(pointerDir, `${hash}.json`)
}

/**
 * Writes a best-effort pointer file mapping `projectDir` to its active dev
 * `distDir` and process identity, returning a cleanup callback that removes
 * the pointer only if it still belongs to this server instance.
 */
export function writeDevServerPointer(options: {
  projectDir: string
  distDir: string
  pid: number
  startedAt: number
  pointerDir?: string
}): () => void {
  const pointerDir = options.pointerDir ?? getDefaultDevServerPointerDir()
  const canonicalDir = canonicalizeProjectDir(options.projectDir)
  const pointerPath = getDevServerPointerPath(canonicalDir, pointerDir)
  const pointer: DevServerPointer = {
    projectDir: canonicalDir,
    distDir: options.distDir,
    pid: options.pid,
    startedAt: options.startedAt,
  }

  try {
    fs.mkdirSync(pointerDir, { recursive: true, mode: 0o700 })
    if (!isSafePointerDirectory(pointerDir)) {
      return () => {}
    }

    const tempPath = `${pointerPath}.${process.pid}.${options.startedAt}.tmp`
    try {
      fs.writeFileSync(tempPath, JSON.stringify(pointer), {
        encoding: 'utf-8',
        mode: 0o600,
      })
      fs.renameSync(tempPath, pointerPath)
    } catch (error) {
      try {
        fs.unlinkSync(tempPath)
      } catch {
        // Ignore cleanup errors for partial temp files.
      }
      throw error
    }
  } catch {
    // Pointer files are a best-effort optimization; CLI discovery still falls
    // back to loading `next.config`.
    return () => {}
  }

  let cleanedUp = false
  const cleanup = () => {
    if (cleanedUp) return
    cleanedUp = true
    process.off('exit', cleanup)
    try {
      const current = readPointerFile(pointerPath)
      if (
        current &&
        current.pid === pointer.pid &&
        current.startedAt === pointer.startedAt
      ) {
        fs.unlinkSync(pointerPath)
      }
    } catch {
      // Ignore best-effort cleanup errors.
    }
  }

  process.once('exit', cleanup)
  return cleanup
}

/**
 * Discovers a running `next dev` server for `projectDir`.
 *
 * Checks the verified temp pointer file first so normal dev sessions avoid
 * evaluating `next.config` (and its plugin side effects) for both default and
 * custom `distDir` configurations. Falls back to `loadDistDirForDevServer`
 * when no verified pointer exists.
 */
export async function discoverDevServer(
  projectDir: string,
  options: {
    pointerDir?: string
    timeoutMs?: number
    retryMs?: number
  } = {}
): Promise<DevServerDiscoveryResult> {
  const pointerDir = options.pointerDir ?? getDefaultDevServerPointerDir()
  const pointerServer = readVerifiedPointerServer(projectDir, pointerDir)
  if (pointerServer) {
    return { found: true, server: pointerServer }
  }

  // No verified pointer was available (e.g. server is still starting, started
  // under an older Next.js version, or tmpdir was unavailable). Fall back to
  // reading `distDir` from `next.config`.
  const { distDir } = await loadDistDirForDevServer(projectDir)
  const lockfilePath = path.join(projectDir, distDir, 'lock')
  const timeoutMs = options.timeoutMs ?? DEV_SERVER_DISCOVERY_TIMEOUT_MS
  const retryMs = options.retryMs ?? DEV_SERVER_DISCOVERY_RETRY_MS
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    const server = readDevServerFromLockfile(lockfilePath, distDir, true)
    if (server) {
      return { found: true, server }
    }
    await new Promise((resolve) => setTimeout(resolve, retryMs))
  }

  return { found: false, lockfilePath, loadedConfig: true }
}

function readVerifiedPointerServer(
  projectDir: string,
  pointerDir: string
): DiscoveredDevServer | undefined {
  if (!isSafePointerDirectory(pointerDir)) {
    return undefined
  }
  const canonicalDir = canonicalizeProjectDir(projectDir)
  const pointerPath = getDevServerPointerPath(canonicalDir, pointerDir)
  const pointer = readPointerFile(pointerPath)
  if (
    !pointer ||
    pointer.projectDir !== canonicalDir ||
    !isProcessAlive(pointer.pid)
  ) {
    return undefined
  }

  // Cross-check the pointer against the project's authoritative lockfile.
  const lockfilePath = path.resolve(projectDir, pointer.distDir, 'lock')
  const server = readDevServerFromLockfile(lockfilePath, pointer.distDir, false)
  if (
    !server ||
    server.info.pid !== pointer.pid ||
    server.info.startedAt !== pointer.startedAt
  ) {
    return undefined
  }

  return server
}

function readDevServerFromLockfile(
  lockfilePath: string,
  distDir: string,
  loadedConfig: boolean
): DiscoveredDevServer | undefined {
  const lockfileContent = readLockfileContent(lockfilePath)
  const info = lockfileContent ? parseDevServerInfo(lockfileContent) : undefined
  // A crashed server can leave a readable file after the OS releases its lock.
  if (!info || typeof info.appUrl !== 'string' || !isProcessAlive(info.pid)) {
    return undefined
  }
  const url = tryParseDevServerUrl(info.appUrl)
  if (!url) {
    return undefined
  }
  return { url, info, distDir, lockfilePath, loadedConfig }
}

function readPointerFile(pointerPath: string): DevServerPointer | undefined {
  try {
    const stat = fs.lstatSync(pointerPath)
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return undefined
    }
    const parsed: unknown = JSON.parse(fs.readFileSync(pointerPath, 'utf-8'))
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('projectDir' in parsed) ||
      !('distDir' in parsed) ||
      !('pid' in parsed) ||
      !('startedAt' in parsed)
    ) {
      return undefined
    }
    const { projectDir, distDir, pid, startedAt } = parsed as Record<
      string,
      unknown
    >
    if (
      typeof projectDir !== 'string' ||
      typeof distDir !== 'string' ||
      distDir.length === 0 ||
      distDir.includes('\0') ||
      path.isAbsolute(distDir) ||
      typeof pid !== 'number' ||
      !Number.isInteger(pid) ||
      pid <= 0 ||
      typeof startedAt !== 'number' ||
      !Number.isFinite(startedAt)
    ) {
      return undefined
    }
    return { projectDir, distDir, pid, startedAt }
  } catch {
    return undefined
  }
}

function isSafePointerDirectory(dir: string): boolean {
  try {
    const stat = fs.lstatSync(dir)
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return false
    }
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      return false
    }
    return true
  } catch {
    return false
  }
}

function canonicalizeProjectDir(projectDir: string): string {
  const resolved = path.resolve(projectDir)
  try {
    return fs.realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

function isProcessAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return false
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}
