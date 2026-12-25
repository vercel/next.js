import path from 'path'
import { realpathSync } from 'fs'

// A substituted drive can point inside the project. Resolve just the drive
// root so that extensionless requests and symlink boundaries stay intact.
function resolveDrive(file: string): string {
  const { root } = path.parse(file)
  return path.join(realpathSync.native(root), file.slice(root.length))
}

export function serializeTurbopackPath(
  projectPath: string,
  request: string,
  kind: 'loader' | 'instrumentationInject'
): string {
  if (!path.isAbsolute(request)) return request

  let relative = path.relative(projectPath, request)
  if (path.isAbsolute(relative) && kind === 'instrumentationInject') {
    // Node can load a loader by absolute path, but Turbopack needs a
    // relative import for injected modules.
    relative = path.relative(resolveDrive(projectPath), resolveDrive(request))
    if (path.isAbsolute(relative)) {
      throw new Error(
        `Cannot resolve instrumentationInject entry "${request}" across drives. Use a path inside the Turbopack root or link the module using experimental.turbopackAdditionalRoots.`
      )
    }
  }

  const result = path.isAbsolute(relative) ? relative : './' + relative
  return path.sep === '\\' ? result.replace(/\\/g, '/') : result
}
