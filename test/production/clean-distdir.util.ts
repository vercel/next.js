import fs from 'fs'
import path from 'path'

/** Entries of the distDir that are kept across builds. */
export const RETAINED_DIST_DIR_ENTRIES: readonly string[] = [
  'cache',
  'dev',
  'diagnostics',
  'lock',
  'trace',
]

/**
 * Lists all files (and empty directories) in `distDir`, relative to it and
 * sorted, except for the top-level entries in `excluded`.
 */
export function listDistDir(
  distDir: string,
  excluded: Iterable<string> = RETAINED_DIST_DIR_ENTRIES
): string[] {
  const excludedSet = new Set(excluded)
  const result: string[] = []
  function list(dir: string, prefix: string) {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    if (prefix && entries.length === 0) {
      result.push(`${prefix}/`)
    }
    for (const entry of entries) {
      if (!prefix && excludedSet.has(entry.name)) continue
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        list(path.join(dir, entry.name), relative)
      } else {
        result.push(relative)
      }
    }
  }
  list(distDir, '')
  return result.sort()
}
