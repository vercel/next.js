/* oxlint-disable import-js/no-extraneous-dependencies */
import { readdirSync, type Dirent } from 'node:fs'
import { green, blue } from 'picocolors'

/**
 * Entries that never block scaffolding. They are not excluded from the
 * generated configs either: VCS metadata, editor/OS files and a few common
 * repository files. (An existing `.gitignore` is replaced by the template's.)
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

// Names that can't be excluded literally: tsconfig `exclude` has no escape
// syntax for `*` and `?` and treats `\` as a path separator, and `.gitignore`
// patterns are line-based.
function isUnexcludableName(name: string): boolean {
  return Array.from(name).some((char) => {
    const code = char.charCodeAt(0)
    return '*?\\'.includes(char) || code < 0x20 || code === 0x7f
  })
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
 *   entries conflict. Every other entry is unrelated to the app; it is
 *   preserved and returned in `preserved`, to be excluded from TypeScript,
 *   ESLint and git. A name that can't be excluded literally (see
 *   `isUnexcludableName`) is a conflict too.
 *
 * When there are conflicts, they are printed and `ok` is `false`.
 */
export function checkTargetDirectory(
  root: string,
  name: string,
  isConflict?: (entryName: string) => boolean
): { ok: boolean; preserved: PreservedEntry[] } {
  const conflicts: Dirent[] = []
  const preserved: PreservedEntry[] = []
  let hasUnexcludableName = false
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (isAllowedEntry(entry.name)) continue
    if (!isConflict || isConflict(entry.name)) {
      conflicts.push(entry)
    } else if (isUnexcludableName(entry.name)) {
      hasUnexcludableName = true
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
    if (hasUnexcludableName) {
      console.log(
        'Entries whose names contain "*", "?", "\\" or control characters are listed because they cannot be excluded from tsconfig.json and .gitignore automatically.'
      )
    }
    if (isConflict) {
      console.log(
        'Other existing files and directories do not conflict and are left untouched.'
      )
    }
    console.log()
    return { ok: false, preserved }
  }

  return { ok: true, preserved }
}
