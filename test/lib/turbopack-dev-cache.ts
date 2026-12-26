import type { Dirent } from 'fs'
import fs from 'fs/promises'
import path from 'path'
import type { NextInstance } from './next-modes/base'
import { retry } from './next-test-utils'

/**
 * Environment variables that make `next dev` persist the Turbopack cache
 * shortly after it becomes idle, even for tiny sessions.
 */
export const persistDevCacheQuicklyEnv = {
  // Test directories are fresh, so a dirty git checkout must not disable
  // the persistent cache.
  TURBO_ENGINE_IGNORE_DIRTY: '1',
  // Persist quickly and even for tiny sessions.
  TURBO_ENGINE_SNAPSHOT_IDLE_TIMEOUT_MILLIS: '1000',
  TURBO_ENGINE_SNAPSHOT_MIN_ACTIVE_TIME_MILLIS: '0',
}

/**
 * Latest modification time of a non-empty committed table in the Turbopack
 * dev cache, or 0 if there is none. Turbopack publishes CURRENT only after
 * the table contents are complete, so a new table alone isn't sufficient.
 */
async function latestCommittedTableWrite(dir: string): Promise<number> {
  // Walk the tree manually: `Dirent.parentPath` is missing on some of the
  // Node.js versions the tests run on.
  let latest = 0
  const entries = await fs
    .readdir(dir, { withFileTypes: true })
    .catch((): Dirent[] => [])
  const current = entries.find(
    (entry) => entry.isFile() && entry.name === 'CURRENT'
  )
  const committedSequence: number = current
    ? JSON.parse(await fs.readFile(path.join(dir, current.name), 'utf8'))
        .max_sequence_number
    : 0
  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      latest = Math.max(latest, await latestCommittedTableWrite(entryPath))
    } else if (entry.isFile() && entry.name.endsWith('.sst')) {
      const sequence = Number(entry.name.slice(0, -4))
      if (!(sequence > 0 && sequence <= committedSequence)) continue
      const stat = await fs.stat(entryPath).catch(() => null)
      if (stat && stat.size > 0) {
        latest = Math.max(latest, stat.mtimeMs)
      }
    }
  }
  return latest
}

/**
 * Waits until an idle snapshot committed a table after `since` (in
 * milliseconds since the epoch). Stopping the dev server doesn't reliably
 * persist the cache, so call this before a restart that needs a warm cache.
 */
export async function waitForDevCacheWrite(
  next: NextInstance,
  since: number
): Promise<void> {
  const cacheDir = path.join(next.testDir, '.next', 'dev', 'cache', 'turbopack')
  await retry(
    async () => {
      expect(await latestCommittedTableWrite(cacheDir)).toBeGreaterThan(since)
    },
    15_000,
    250
  )
}
