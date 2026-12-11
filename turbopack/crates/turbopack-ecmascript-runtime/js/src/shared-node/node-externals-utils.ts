/* eslint-disable @typescript-eslint/no-unused-vars */

declare var RUNTIME_PUBLIC_PATH: string
declare var RELATIVE_ROOT_PATH: string
declare var ASSET_PREFIX: string

const path = require('path')

const relativePathToRuntimeRoot = path.relative(RUNTIME_PUBLIC_PATH, '.')
// Compute the relative path to the `distDir`.
const relativePathToDistRoot = path.join(
  relativePathToRuntimeRoot,
  RELATIVE_ROOT_PATH
)
const RUNTIME_ROOT = path.resolve(__filename, relativePathToRuntimeRoot)
// Compute the absolute path to the root, by stripping distDir from the absolute path to this file.
const ABSOLUTE_ROOT = path.resolve(__filename, relativePathToDistRoot)

/**
 * Returns an absolute path to the given module path.
 * Module path should be relative, either path to a file or a directory.
 *
 * This fn allows to calculate an absolute path for some global static values, such as
 * `__dirname` or `import.meta.url` that Turbopack will not embeds in compile time.
 * See ImportMetaBinding::code_generation for the usage.
 */
function resolveAbsolutePath(modulePath?: string): string {
  if (modulePath) {
    return path.join(ABSOLUTE_ROOT, modulePath)
  }
  return ABSOLUTE_ROOT
}
Context.prototype.P = resolveAbsolutePath

/**
 * Translates an absolute path back to the `/ROOT/<path>` form the bundler uses for project
 * paths. `root` is the path of the root (see `resolveAbsolutePath`) in that form, without the
 * `/ROOT/` prefix.
 *
 * Requests with a dynamic part that are built from `__dirname` or `__filename` (e.g.
 * `path.join(__dirname, name)`) are absolute paths at runtime, while the keys of their module
 * context are in the `/ROOT/<path>` form. Other requests are returned unchanged.
 *
 * The keys keep the segments of the request as written (e.g. `__dirname + '/../a.js'`), so the
 * part of the request after the root (or, for modules outside of it, after the root of the
 * filesystem) is kept as is. Only the native separators are replaced.
 */
function toProjectPath(request: string, root: string): string {
  if (
    typeof request !== 'string' ||
    request.startsWith('/ROOT/') ||
    !path.isAbsolute(request)
  ) {
    return request
  }
  // On Windows, requests can mix `\` (e.g. from `__dirname`) and `/` separators.
  const toSlashes =
    path.sep === '\\' ? (p: string) => p.replace(/\\/g, '/') : (p: string) => p
  const withTrailingSlash = (p: string) => (p.endsWith('/') ? p : p + '/')
  const slashRequest = toSlashes(request)
  const absoluteRoot = toSlashes(ABSOLUTE_ROOT)
  const rootPrefix = withTrailingSlash(absoluteRoot)
  if (slashRequest.startsWith(rootPrefix)) {
    const rest = slashRequest.slice(rootPrefix.length)
    return root ? `/ROOT/${root}/${rest}` : `/ROOT/${rest}`
  }
  if (slashRequest === absoluteRoot) {
    return root ? `/ROOT/${root}` : '/ROOT/'
  }
  if (!root) {
    // The root is the root of the filesystem, so the request is outside of it.
    return request
  }
  // e.g. a module outside of the root, but in the same filesystem. `root` is the path of
  // `ABSOLUTE_ROOT` in the filesystem, so going up as many directories gives the location of
  // the filesystem root.
  const fsRoot = path.resolve(ABSOLUTE_ROOT, ...root.split('/').map(() => '..'))
  const fsRootPrefix = withTrailingSlash(toSlashes(fsRoot))
  if (slashRequest.startsWith(fsRootPrefix)) {
    return `/ROOT/${slashRequest.slice(fsRootPrefix.length)}`
  }
  // e.g. outside of the filesystem, or on another drive on Windows
  return request
}
Context.prototype.p = toProjectPath

/**
 * Returns an absolute `file://` URL for the given module path, which is
 * relative to the project root or the named `root`.
 *
 * Uses `url.pathToFileURL` so that the resulting URL is a valid file URI on
 * all platforms (forward slashes on Windows, drive letters handled
 * correctly, path segments URL-encoded).
 *
 * The location of a named `root` isn't known at runtime (the output may have
 * been moved away from the sources), so this returns a placeholder URL for it.
 */
function resolveFileUrl(modulePath: string, root?: string): string {
  if (root !== undefined) {
    return placeholderFileUrl(modulePath, root)
  }
  return require('url').pathToFileURL(resolveAbsolutePath(modulePath)).href
}
Context.prototype.F = resolveFileUrl
