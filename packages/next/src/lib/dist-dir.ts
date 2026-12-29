import * as path from 'node:path'
import { CLIENT_PUBLIC_FILES_PATH } from '../shared/lib/constants'

/** Directories under the application root whose contents Next.js serves over HTTP. */
const SERVED_STATIC_ROOTS = [
  {
    name: CLIENT_PUBLIC_FILES_PATH,
    errorUrl: 'https://nextjs.org/docs/messages/can-not-output-to-public',
  },
  {
    name: 'static',
    errorUrl: 'https://nextjs.org/docs/messages/can-not-output-to-static',
  },
] as const

export class InvalidDistDirError extends Error {
  constructor(distDir: string, appDir: string, workspaceRoot: string) {
    super(
      `The configured distDir should be inside of the application directory ` +
        `or the workspace containing it, and must not contain the application ` +
        `directory itself:\n\n` +
        `  distDir:        ${distDir}\n` +
        `  application:    ${appDir}\n` +
        `  workspace root: ${workspaceRoot}\n\n` +
        `Read more: https://nextjs.org/docs/messages/invalid-dist-dir`
    )
    this.name = 'InvalidDistDirError'
  }
}

export class ReservedDistDirError extends Error {
  constructor(
    reservedDirName: string,
    errorUrl: string,
    distDir: string,
    reservedDir: string
  ) {
    const resolvedPaths =
      distDir === reservedDir
        ? ''
        : `\n\n  distDir:   ${distDir}\n  reserved:  ${reservedDir}`

    super(
      `The '${reservedDirName}' directory is reserved in Next.js and can not ` +
        `be set as the 'distDir' or contain it. Next.js serves that directory ` +
        `over HTTP, so build output written there exposes private artifacts ` +
        `such as the Server Actions encryption key.` +
        `${resolvedPaths}\n\n` +
        `Read more: ${errorUrl}`
    )
    this.name = 'ReservedDistDirError'
  }
}

/** Whether `descendant` is strictly inside `ancestor`. */
// TODO: Account for symlinks when validating containment.
function isStrictlyInside(ancestor: string, descendant: string): boolean {
  const relative = path.relative(path.resolve(ancestor), descendant)
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith('..' + path.sep) &&
    !path.isAbsolute(relative)
  )
}

/**
 * Throws unless `distDir` is inside the application or workspace, without
 * containing the application itself or overlapping a served static root.
 */
export function verifyDistDir(
  distDir: string,
  appDir: string,
  workspaceRoot: string
): void {
  const resolvedDistDir = path.resolve(distDir)
  const resolvedAppDir = path.resolve(appDir)
  const resolvedWorkspaceRoot = path.resolve(workspaceRoot)

  const isInsideBoundary =
    isStrictlyInside(resolvedAppDir, resolvedDistDir) ||
    isStrictlyInside(resolvedWorkspaceRoot, resolvedDistDir)
  const containsApp =
    resolvedDistDir === resolvedAppDir ||
    isStrictlyInside(resolvedDistDir, resolvedAppDir)

  if (!isInsideBoundary || containsApp) {
    throw new InvalidDistDirError(
      resolvedDistDir,
      resolvedAppDir,
      resolvedWorkspaceRoot
    )
  }

  for (const { name, errorUrl } of SERVED_STATIC_ROOTS) {
    const servedRoot = path.join(resolvedAppDir, name)

    if (
      resolvedDistDir === servedRoot ||
      isStrictlyInside(servedRoot, resolvedDistDir)
    ) {
      throw new ReservedDistDirError(
        name,
        errorUrl,
        resolvedDistDir,
        servedRoot
      )
    }
  }
}
