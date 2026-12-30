import fs from 'fs/promises'
import path from 'path'

/**
 * Simulates a fresh git clone: sets the access and modification times of
 * `root` and of every file, directory and symlink in it to `time` (two seconds
 * ago by default). Skips the build output and cache (`.next`) and installed
 * packages (`node_modules`).
 */
export async function resetMtimes(
  root: string,
  time: Date = new Date(Date.now() - 2_000)
): Promise<void> {
  async function visit(dir: string) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.name === '.next' || entry.name === 'node_modules') continue
      const entryPath = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        // The times of the symlink itself, not of its target.
        await fs.lutimes(entryPath, time, time)
        continue
      }
      if (entry.isDirectory()) await visit(entryPath)
      await fs.utimes(entryPath, time, time)
    }
  }
  await visit(root)
  await fs.utimes(root, time, time)
}
