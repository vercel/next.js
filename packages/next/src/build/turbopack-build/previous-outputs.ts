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
}

/** Deletes what the build didn't reuse of the previous build's outputs. */
export async function deletePreviousOutputs(distDir: string): Promise<void> {
  await fs.rm(path.join(distDir, PREVIOUS_OUTPUTS_DIR), {
    recursive: true,
    force: true,
  })
}
