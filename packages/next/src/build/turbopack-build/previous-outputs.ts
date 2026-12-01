import fs from 'fs/promises'
import path from 'path'

/**
 * The directory below the dist dir that a Turbopack build moves the previous build's outputs to
 * before it builds, see `moveOutputsAside`. Directly below the dist dir, which the build holds the
 * lock of, rather than in a directory that may link elsewhere (e.g. `cache`). It's visible in the
 * dist dir until the Turbopack build finished, e.g. to `onBeforeDeferredEntries`.
 */
export const PREVIOUS_OUTPUTS_DIR = 'turbopack-previous-outputs'

/**
 * Cleans `distDir` like deleting everything but `keep`, but moves it to `PREVIOUS_OUTPUTS_DIR`
 * instead, with the same layout. Outputs that the build restores from its persistent cache take
 * the previous build's file from there if it has the content they want, instead of computing it
 * again.
 */
export async function moveOutputsAside(
  distDir: string,
  keep: Set<string>
): Promise<void> {
  const previous = path.join(distDir, PREVIOUS_OUTPUTS_DIR)
  await fs.rm(previous, { recursive: true, force: true })
  await fs.mkdir(previous)
  const entries = await fs.readdir(distDir)
  await Promise.all(
    entries
      .filter((entry) => !keep.has(entry) && entry !== PREVIOUS_OUTPUTS_DIR)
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
  // Outputs that the previous build deleted after using them, see `retainOutput`.
  const retained = path.join(distDir, RETAINED_OUTPUTS_DIR)
  const retainedStat = await fs.lstat(retained).catch(() => undefined)
  if (retainedStat?.isDirectory()) {
    const retainedEntries = await fs.readdir(retained, {
      recursive: true,
      withFileTypes: true,
    })
    for (const entry of retainedEntries) {
      // Not through links, which can lead out of them.
      if (!entry.isFile()) {
        continue
      }
      const from = path.join(entry.parentPath, entry.name)
      const to = path.join(previous, path.relative(retained, from))
      try {
        await fs.mkdir(path.dirname(to), { recursive: true })
        await fs.rename(from, to)
      } catch {
        // Not reusable then.
      }
    }
  }
  await fs.rm(retained, { recursive: true, force: true })
}

/**
 * Where a Turbopack build keeps outputs that it deletes after using them, until the next build
 * moves them to `PREVIOUS_OUTPUTS_DIR`, see `retainOutput`.
 */
const RETAINED_OUTPUTS_DIR = path.join('cache', 'turbopack-retained-outputs')

/**
 * Deletes `file`, an output in `distDir` that the build doesn't need anymore (e.g. the server
 * bundle of a page that was exported), but keeps it for the next build, which reuses it if it
 * writes the same content.
 */
export async function retainOutput(
  distDir: string,
  file: string
): Promise<void> {
  const retained = path.join(
    distDir,
    RETAINED_OUTPUTS_DIR,
    path.relative(distDir, file)
  )
  try {
    await fs.mkdir(path.dirname(retained), { recursive: true })
    await fs.rename(file, retained)
  } catch {
    await fs.unlink(file)
  }
}

/** Deletes what the build didn't reuse of the previous build's outputs. */
export async function deletePreviousOutputs(distDir: string): Promise<void> {
  await fs.rm(path.join(distDir, PREVIOUS_OUTPUTS_DIR), {
    recursive: true,
    force: true,
  })
}
