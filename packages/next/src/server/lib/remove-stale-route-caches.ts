import { promises as fs } from 'fs'
import path from 'path'
import { isRouteCacheBuildDirectory } from './route-cache-build-directory'
import { ROUTE_CACHE_DIRECTORY } from './route-cache-key'

/**
 * Frees the disk space of the runtime response caches other builds left in
 * `.next/server/route-cache`. Nothing reads them, so a failure is harmless.
 */
export async function removeStaleRouteCaches(
  serverDistDir: string,
  buildDirectory: string
): Promise<void> {
  const routeCacheDir = path.join(serverDistDir, ROUTE_CACHE_DIRECTORY)
  try {
    const entries = await fs.readdir(routeCacheDir)
    await Promise.allSettled(
      entries
        .filter(
          (entry) =>
            entry !== buildDirectory && isRouteCacheBuildDirectory(entry)
        )
        .map((entry) =>
          fs.rm(path.join(routeCacheDir, entry), {
            recursive: true,
            force: true,
          })
        )
    )
  } catch {}
}
