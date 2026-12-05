/* eslint-disable import/no-extraneous-dependencies */
import { readdirSync } from 'node:fs'
import { green, blue } from 'picocolors'

export function isFolderEmpty(
  root: string,
  name: string,
  example?: string
): boolean {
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

  const conflicts = readdirSync(root, { withFileTypes: true }).filter(
    (entry) =>
      !validFilesOrFolders.includes(entry.name) &&
      // Built-in templates leave a pre-existing scratch directory alone.
      (example || entry.name !== 'tmp' || !entry.isDirectory()) &&
      // Support IntelliJ IDEA-based editors
      !/\.iml$/.test(entry.name)
  )

  if (conflicts.length > 0) {
    console.log(
      `The directory ${green(name)} contains files that could conflict:`
    )
    console.log()
    for (const entry of conflicts) {
      console.log(
        `  ${entry.isDirectory() ? blue(entry.name) + '/' : entry.name}`
      )
    }
    console.log()
    console.log(
      'Either try using a new directory name, or remove the files listed above.'
    )
    console.log()
    return false
  }

  return true
}
