import fs from 'fs/promises'
import path from 'path'

/**
 * The directory below the dist dir that a Turbopack build moves the previous build's outputs to
 * before it builds, see `moveOutputsAside`. Directly below the dist dir, which the build holds the
 * lock of, rather than in a directory that may link elsewhere (e.g. `cache`). It's visible in the
 * dist dir until the Turbopack build finished, e.g. to `onBeforeDeferredEntries`.
 */
const PREVIOUS_OUTPUTS_DIR = 'turbopack-previous-outputs'

/**
 * Where a Turbopack build keeps outputs that it deletes after using them, until the next build,
 * see `retainOutput`. In the cache, which isn't part of the build's output.
 */
const RETAINED_OUTPUTS_DIR = path.join('cache', 'turbopack-retained-outputs')

/**
 * The directory below the dist dir that a Turbopack build moves `RETAINED_OUTPUTS_DIR` to before
 * it builds, like `PREVIOUS_OUTPUTS_DIR`.
 */
const PREVIOUS_RETAINED_OUTPUTS_DIR = 'turbopack-previous-retained-outputs'

/** Whether `dir` is a directory, not a link to one. */
async function isDirectory(dir: string): Promise<boolean> {
  const stat = await fs.lstat(dir).catch(() => undefined)
  return stat?.isDirectory() ?? false
}

/**
 * Cleans `distDir` like deleting everything but `keep`, but moves it to `PREVIOUS_OUTPUTS_DIR`
 * instead, with the same layout, and moves the outputs that the previous build retained (see
 * `retainOutput`) to `PREVIOUS_RETAINED_OUTPUTS_DIR`. Outputs that the build would compute again
 * take the previous build's file from there if it has the content they want. Returns those
 * directories.
 */
export async function moveOutputsAside(
  distDir: string,
  keep: Set<string>
): Promise<string[]> {
  await deletePreviousOutputs(distDir)
  const previous = path.join(distDir, PREVIOUS_OUTPUTS_DIR)
  await fs.mkdir(previous)
  const entries = await fs.readdir(distDir)
  await Promise.all(
    entries
      .filter(
        (entry) =>
          !keep.has(entry) &&
          entry !== PREVIOUS_OUTPUTS_DIR &&
          entry !== PREVIOUS_RETAINED_OUTPUTS_DIR
      )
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
  const dirs = [PREVIOUS_OUTPUTS_DIR]
  // Only from a cache that's a directory of the dist dir, not a link to another one.
  const retained = path.join(distDir, RETAINED_OUTPUTS_DIR)
  if (
    (await isDirectory(path.join(distDir, 'cache'))) &&
    (await isDirectory(retained))
  ) {
    try {
      await fs.rename(
        retained,
        path.join(distDir, PREVIOUS_RETAINED_OUTPUTS_DIR)
      )
      dirs.push(PREVIOUS_RETAINED_OUTPUTS_DIR)
    } catch {
      // Not reusable then.
    }
  }
  return dirs
}

/**
 * Deletes `file`, an output in `distDir` that the build doesn't need anymore (e.g. the server
 * bundle of a page that was exported), but keeps it for the next build, which reuses it if it
 * writes the same content.
 */
export async function retainOutput(
  distDir: string,
  file: string
): Promise<void> {
  // Only an output in the dist dir.
  const relative = path.relative(distDir, file)
  const inDistDir =
    relative !== '' &&
    !path.isAbsolute(relative) &&
    !relative.split(path.sep).includes('..')
  // Only through directories of the dist dir, not links to other ones: from the cache down to the
  // directory it's retained in.
  const parents = path
    .join(RETAINED_OUTPUTS_DIR, path.dirname(relative))
    .split(path.sep)
  let dir = distDir
  let confined = inDistDir
  for (const parent of confined ? parents : []) {
    dir = path.join(dir, parent)
    await fs.mkdir(dir).catch(() => {})
    if (!(await isDirectory(dir))) {
      confined = false
      break
    }
  }
  if (confined) {
    try {
      await fs.rename(file, path.join(dir, path.basename(file)))
      return
    } catch {
      // Deleted instead.
    }
  }
  await fs.rm(file, { force: true })
}

/** Deletes what the build didn't reuse of the previous build's outputs. */
export async function deletePreviousOutputs(distDir: string): Promise<void> {
  await Promise.all(
    [PREVIOUS_OUTPUTS_DIR, PREVIOUS_RETAINED_OUTPUTS_DIR].map((dir) =>
      fs.rm(path.join(distDir, dir), { recursive: true, force: true })
    )
  )
}
