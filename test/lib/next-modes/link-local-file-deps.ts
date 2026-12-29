import fs from 'node:fs/promises'
import path from 'node:path'

/**
 * Symlinks local `file:` directory dependencies declared in a test fixture's
 * `dependencies` into `<testDir>/node_modules/<name>` when running with
 * `NEXT_SKIP_ISOLATE=1` (where `pnpm install` is skipped).
 *
 * Non-directory `file:` targets (such as `.tgz` tarballs), missing paths,
 * targets escaping `testDir`, and already-present entries under `node_modules`
 * are skipped without throwing.
 */
export async function linkLocalFileDependencies(
  testDir: string,
  dependencies: Record<string, string>
): Promise<void> {
  const resolvedTestDir = path.resolve(testDir)
  const nodeModulesDir = path.join(resolvedTestDir, 'node_modules')

  for (const [depName, depSpec] of Object.entries(dependencies)) {
    if (typeof depSpec !== 'string' || !depSpec.startsWith('file:')) {
      continue
    }
    const rawTarget = depSpec.slice('file:'.length)
    if (!rawTarget) {
      continue
    }

    const linkPath = path.resolve(nodeModulesDir, depName)
    if (
      linkPath === nodeModulesDir ||
      !linkPath.startsWith(nodeModulesDir + path.sep)
    ) {
      continue
    }

    const targetPath = path.resolve(resolvedTestDir, rawTarget)
    if (
      targetPath === resolvedTestDir ||
      !targetPath.startsWith(resolvedTestDir + path.sep)
    ) {
      continue
    }

    let targetStat
    try {
      targetStat = await fs.stat(targetPath)
    } catch {
      continue
    }
    if (!targetStat.isDirectory()) {
      continue
    }

    try {
      await fs.lstat(linkPath)
      continue
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err
      }
    }

    await fs.mkdir(path.dirname(linkPath), { recursive: true })
    const relativeTarget = path.relative(path.dirname(linkPath), targetPath)
    await fs.symlink(
      process.platform === 'win32' ? targetPath : relativeTarget,
      linkPath,
      process.platform === 'win32' ? 'junction' : 'dir'
    )
  }
}
