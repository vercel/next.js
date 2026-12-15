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

/** Throws when `distDir` overlaps a served static root of the application. */
export function verifyDistDir(distDir: string, appDir: string): void {
  const resolvedDistDir = path.resolve(distDir)
  const resolvedAppDir = path.resolve(appDir)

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
