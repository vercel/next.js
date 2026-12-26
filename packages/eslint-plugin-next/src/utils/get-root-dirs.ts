import { globSync } from 'fast-glob'
import type { Rule } from 'eslint'

/**
 * Process a Next.js root directory glob.
 */
const processRootDir = (rootDir: string, cwd: string): string[] => {
  return globSync(rootDir.replace(/\\/g, '/'), {
    cwd,
    onlyDirectories: true,
    absolute: true,
  })
}

/**
 * Gets one or more Root, returns an array of root directories.
 */
export const getRootDirs = (context: Rule.RuleContext) => {
  let rootDirs = [context.cwd]

  const nextSettings: { rootDir?: string | string[] } =
    context.settings.next || {}
  let rootDir = nextSettings.rootDir

  if (typeof rootDir === 'string') {
    rootDirs = processRootDir(rootDir, context.cwd)
  } else if (Array.isArray(rootDir)) {
    rootDirs = rootDir
      .map((dir) =>
        typeof dir === 'string' ? processRootDir(dir, context.cwd) : []
      )
      .flat()
  }

  return rootDirs
}
