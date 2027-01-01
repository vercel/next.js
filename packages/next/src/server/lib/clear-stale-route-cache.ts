import { promises as fs } from 'fs'
import path from 'path'
import * as Log from '../../build/output/log'
import { BUILD_ID_FILE } from '../../shared/lib/constants'
import { ROUTE_CACHE_DIRECTORY } from './route-cache-key'

/**
 * Removes the response cache entries another build left in
 * `.next/server/route-cache`. The server writes them at runtime, so they
 * survive a deploy that copies a new build over an existing `.next`, and their
 * HTML references chunks and Server Actions the new build doesn't have.
 *
 * Entries of the current build are kept, so they still survive a restart.
 */
export async function clearStaleRouteCache(
  distDir: string,
  deploymentId: string | undefined
): Promise<void> {
  const routeCacheDir = path.join(distDir, 'server', ROUTE_CACHE_DIRECTORY)
  const ownerFile = path.join(routeCacheDir, BUILD_ID_FILE)
  const buildId = await fs.readFile(path.join(distDir, BUILD_ID_FILE), 'utf8')
  // The build ID is a constant when a deployment ID is configured.
  const owner = JSON.stringify([buildId.trim(), deploymentId ?? ''])

  if ((await fs.readFile(ownerFile, 'utf8').catch(() => null)) === owner) {
    return
  }

  try {
    // The directory itself can be a mount point, so only its content is removed.
    const entries = await fs.readdir(routeCacheDir).catch((error) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    await Promise.all(
      entries.map((entry) =>
        fs.rm(path.join(routeCacheDir, entry), { recursive: true, force: true })
      )
    )
  } catch (error) {
    Log.warn(
      `Could not remove the cached responses of a previous build from ${routeCacheDir}. They may be served instead of the current build.`,
      error
    )
    return
  }

  try {
    await fs.mkdir(routeCacheDir, { recursive: true })
    await fs.writeFile(ownerFile, owner)
  } catch {
    // Nothing can be cached on a read-only file system either.
  }
}
