import fs from 'fs/promises'
import path from 'path'

/**
 * Where a Turbopack build moves the previous build's outputs before it builds, see
 * `moveOutputsAside`.
 */
export function previousOutputsDir(distDir: string): string {
  return path.join(distDir, 'cache', 'turbopack-previous-outputs')
}

/**
 * Cleans `distDir` like deleting everything but `keep`, but moves it to
 * `previousOutputsDir(distDir)` instead, with the same layout. Outputs that the build restores
 * from its persistent cache take the previous build's file from there if it has the content they
 * want, instead of computing it again. Returns that directory.
 */
export async function moveOutputsAside(
  distDir: string,
  keep: Set<string>
): Promise<string> {
  const previous = previousOutputsDir(distDir)
  await fs.rm(previous, { recursive: true, force: true })
  await fs.mkdir(previous, { recursive: true })
  const entries = await fs.readdir(distDir)
  await Promise.all(
    entries
      .filter((entry) => !keep.has(entry))
      .map(async (entry) => {
        const from = path.join(distDir, entry)
        try {
          await fs.rename(from, path.join(previous, entry))
        } catch {
          // Not reusable then.
          await fs.rm(from, { recursive: true, force: true })
        }
      })
  )
  return previous
}
