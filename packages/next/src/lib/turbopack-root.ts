import fs from 'fs'
import path from 'path'
import { normalizePath } from './normalize-path'

function isPathInside(parent: string, child: string): boolean {
  const relativePath = path.relative(parent, child)
  return (
    relativePath !== '..' &&
    !relativePath.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relativePath)
  )
}

export function getTurbopackSwcPluginRequest(
  plugin: string,
  rootPath: string,
  projectPath: string
): string {
  if (!path.isAbsolute(plugin)) {
    return plugin
  }

  let resolved = plugin
  if (!isPathInside(rootPath, resolved)) {
    // The CLI realpaths the project directory. An absolute plugin path may
    // still use a symlink to that directory.
    try {
      resolved = fs.realpathSync(plugin)
    } catch {
      // Use the configured path in the root containment diagnostic.
    }
    if (!isPathInside(rootPath, resolved)) {
      throw new Error(
        `The SWC plugin "${plugin}" is not inside the Turbopack root directory "${rootPath}". Configure \`turbopack.root\` to contain the project and plugin.` +
          '\n\nLearn more: https://nextjs.org/docs/app/api-reference/config/next-config-js/turbopack#root-directory'
      )
    }
  }

  return './' + normalizePath(path.relative(projectPath, resolved))
}

/**
 * Returns the project directory relative to the Turbopack root, as expected by
 * `ProjectOptions.projectPath`.
 *
 * Turbopack requires the project directory to be inside the root directory
 * (`turbopack.root` / `outputFileTracingRoot`). The project directory has
 * already been resolved with `realpath`, while the configured root is used as
 * given, so a root that only contains the project through a symlink is not
 * considered to contain it. Throw a configuration error here instead of letting
 * Turbopack fail with an internal error.
 */
export function getTurbopackProjectPath(
  rootPath: string,
  projectDir: string
): string {
  if (!isPathInside(rootPath, projectDir)) {
    let message =
      `The project directory "${projectDir}" is not inside the Turbopack root directory "${rootPath}".\n` +
      '`turbopack.root` (and `outputFileTracingRoot`) must be the project directory or one of its parent directories.'

    let realRootPath: string | undefined
    try {
      realRootPath = fs.realpathSync(rootPath)
    } catch {
      // The hint below is best-effort; a missing root needs no extra hint.
    }

    if (
      realRootPath !== undefined &&
      realRootPath !== rootPath &&
      isPathInside(realRootPath, projectDir)
    ) {
      message +=
        `\n\nThe root directory "${rootPath}" resolves to "${realRootPath}" through a symbolic link. ` +
        'Symbolic links are not supported in `turbopack.root` / `outputFileTracingRoot`. ' +
        `Use the resolved path instead, e.g. \`turbopack: { root: fs.realpathSync(...) }\`.`
    }

    message +=
      '\n\nLearn more: https://nextjs.org/docs/app/api-reference/config/next-config-js/turbopack#root-directory'

    throw new Error(message)
  }

  return normalizePath(path.relative(rootPath, projectDir) || '.')
}
