/* oxlint-disable import-js/no-extraneous-dependencies */
import { readdirSync, type Dirent } from 'node:fs'
import { green, blue } from 'picocolors'

/**
 * Entries that never block scaffolding: VCS metadata, editor/OS files and a
 * few common repository files. (An existing `.gitignore` is replaced by the
 * template's.)
 */
const validFilesOrFolders = [
  '.claude',
  '.cursor',
  '.DS_Store',
  '.git',
  '.gitattributes',
  '.gitignore',
  '.gitlab-ci.yml',
  '.hg',
  '.hgcheck',
  '.hgignore',
  '.idea',
  '.npmignore',
  '.travis.yml',
  '.vscode',
  '.zed',
  'LICENSE',
  'Thumbs.db',
  'docs',
  'mkdocs.yml',
  'npm-debug.log',
  'yarn-debug.log',
  'yarn-error.log',
  'yarnrc.yml',
  '.yarn',
]

function isAllowedEntry(name: string): boolean {
  return (
    validFilesOrFolders.includes(name) ||
    // Support IntelliJ IDEA-based editors
    /\.iml$/.test(name)
  )
}

export interface PreservedEntry {
  name: string
  isDirectory: boolean
}

function formatEntry(entry: Dirent): string {
  return entry.isDirectory() ? `${blue(entry.name)}/` : entry.name
}

/**
 * Checks whether the app can be created in `root`.
 *
 * - Without `isConflict` every entry that is not allowlisted is a conflict.
 *   This is used when the files that will be written are not known up front
 *   (e.g. `--example`).
 * - With `isConflict` (which matches the top-level entries the selected
 *   template writes or that Next.js would pick up alongside them), only those
 *   entries conflict. Every other entry is unrelated to the template; it is
 *   left untouched, becomes part of the project and is returned in
 *   `preserved`.
 * - `partial` marks an `isConflict` that covers only the entries that conflict
 *   whatever the options are (checked before the interactive prompts); the
 *   message then says that more entries may conflict.
 *
 * When there are conflicts, they are printed and `ok` is `false`.
 */
export function checkTargetDirectory(
  root: string,
  name: string,
  isConflict?: (entryName: string) => boolean,
  { partial = false }: { partial?: boolean } = {}
): { ok: boolean; preserved: PreservedEntry[] } {
  const conflicts: Dirent[] = []
  const preserved: PreservedEntry[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (isAllowedEntry(entry.name)) continue
    if (!isConflict || isConflict(entry.name)) {
      conflicts.push(entry)
    } else {
      preserved.push({ name: entry.name, isDirectory: entry.isDirectory() })
    }
  }

  if (conflicts.length > 0) {
    console.log(
      `The directory ${green(name)} contains files that could conflict:`
    )
    console.log()
    for (const entry of conflicts) {
      console.log(`  ${formatEntry(entry)}`)
    }
    console.log()
    console.log(
      'Either try using a new directory name, or move or remove the entries listed above.'
    )
    if (isConflict) {
      console.log(
        partial
          ? 'Other existing files and directories are left untouched, but some of them may also conflict depending on the options you choose.'
          : 'Other existing files and directories do not conflict and are left untouched.'
      )
    }
    console.log()
    return { ok: false, preserved }
  }

  return { ok: true, preserved }
}
