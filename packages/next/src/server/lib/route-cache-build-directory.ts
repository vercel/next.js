import type { CacheFs } from '../../shared/lib/utils'
import { BUILD_ID_FILE } from '../../shared/lib/constants'
import path from '../../shared/lib/isomorphic/path'
import { ROUTE_CACHE_DIRECTORY, sha256 } from './route-cache-key'

const BUILD_DIRECTORY_PREFIX = 'build-'

// The server and the bundled route runtimes each have a copy of this module.
const buildDirectoriesSymbol = Symbol.for('@next/route-cache-build-directories')
const globalWithBuildDirectories = globalThis as typeof globalThis & {
  [buildDirectoriesSymbol]?: Map<string, string>
}

/**
 * Names the directory in `route-cache` for the entries a build's server writes
 * at runtime. They survive a deploy that copies a new build over an existing
 * `.next`, but their HTML references chunks and Server Actions only the build
 * that rendered them has. Returns `undefined` without a production build.
 *
 * The first result is kept, as a running server still renders its own build
 * after `.next` was replaced. `next start` calls this before it takes requests.
 */
export function getRouteCacheBuildDirectory(
  serverDistDir: string,
  // Passed in, as file tracing would follow direct calls with these paths.
  fs: Pick<CacheFs, 'readFileSync' | 'statSync'>
): string | undefined {
  const directories = (globalWithBuildDirectories[buildDirectoriesSymbol] ??=
    new Map())
  const cacheKey = path.resolve(serverDistDir)
  let directory = directories.get(cacheKey)
  if (directory === undefined) {
    const buildIdFile = path.join(cacheKey, '..', BUILD_ID_FILE)
    let identity: string
    try {
      identity = JSON.stringify([
        fs.readFileSync(buildIdFile, 'utf8').trim(),
        // The build ID is a constant when a deployment ID is configured.
        process.env.NEXT_DEPLOYMENT_ID || '',
        // Both stay the same when a commit is built again, for example because
        // its content changed.
        fs.statSync(buildIdFile).mtimeMs,
      ])
    } catch {
      return undefined
    }
    directory = `${BUILD_DIRECTORY_PREFIX}${sha256(identity).slice(0, 16)}`
    directories.set(cacheKey, directory)
  }
  return directory
}

export function isRouteCacheBuildDirectory(name: string): boolean {
  return name.startsWith(BUILD_DIRECTORY_PREFIX)
}

/**
 * Maps a response key to the key its runtime entry is stored under. Files
 * written by the build keep the response key.
 */
export function getRuntimeRouteCacheKey(
  key: string,
  buildDirectory: string | undefined
): string {
  const root = `/${ROUTE_CACHE_DIRECTORY}/`
  return buildDirectory && key.startsWith(root)
    ? `${root}${buildDirectory}/${key.slice(root.length)}`
    : key
}
