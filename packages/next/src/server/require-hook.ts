// Synchronously inject a require hook for webpack and webpack/. It's required to use the internal ncc webpack version.
// This is needed for userland plugins to attach to the same webpack instance as Next.js'.
// Individually compiled modules are as defined for the compilation in bundles/webpack/packages/*.

// This module will only be loaded once per process.
const path = require('path') as typeof import('path')
const mod = require('module') as typeof import('module')
const originalRequire = mod.prototype.require
const resolveFilename =
  // @ts-expect-error
  mod._resolveFilename

let resolve: typeof require.resolve = process.env.NEXT_MINIMAL
  ? // @ts-ignore
    __non_webpack_require__.resolve
  : require.resolve

export const hookPropertyMap = new Map()

export const defaultOverrides: Record<string, string> = {}

try {
  Object.assign(defaultOverrides, {
    'styled-jsx': path.dirname(resolve('styled-jsx/package.json')),
    'styled-jsx/style': resolve('styled-jsx/style'),
    'styled-jsx/style.js': resolve('styled-jsx/style'),
  })
} catch (_) {}

const toResolveMap = (map: Record<string, string>): [string, string][] => {
  const resolveMap: [string, string][] = []
  for (const [key, value] of Object.entries(map)) {
    try {
      resolveMap.push([key, resolve(value)])
    } catch {}
  }
  return resolveMap
}

export function addHookAliases(aliases: [string, string][] = []) {
  for (const [key, value] of aliases) {
    hookPropertyMap.set(key, value)
  }
}

addHookAliases(toResolveMap(defaultOverrides))

// This path is only used to check where an import came from. Do not trace
// every file under Next's dist directory.
const nextDistPrefix =
  path.resolve(/* turbopackIgnore: true */ __dirname, '..') + path.sep
const styledJsxPrefix = defaultOverrides['styled-jsx']
  ? defaultOverrides['styled-jsx'] + path.sep
  : undefined
const reactRequest = /^(?:react|react-dom)(?:\/|$)/
let projectReactDir: string | undefined

/** Returns the app directory if Next.js resolves to a different React pair. */
export function getProjectReactDir(dir: string): string | undefined {
  const resolution = { paths: [dir] }
  let needsBinding = false
  for (const name of ['react', 'react-dom']) {
    let fromProject: string
    try {
      fromProject = resolve(name, resolution)
    } catch {
      // Leave missing dependency diagnostics to the caller.
      return
    }
    try {
      needsBinding ||= fromProject !== resolve(name)
    } catch {
      // Next can be installed above both of its React peer dependencies.
      needsBinding = true
    }
  }
  return needsBinding ? dir : undefined
}

/**
 * Used only by the single-project production CLI and its build workers.
 * Custom servers must not share a process-wide binding across projects.
 */
export function bindProjectReactForCli(dir: string) {
  projectReactDir = getProjectReactDir(dir)
}

export function getBoundProjectReactDir() {
  return projectReactDir
}

// The precompiled minimal server does not run as a CLI build worker.
if (
  !process.env.NEXT_MINIMAL &&
  process.env.__NEXT_PRIVATE_BUILD_PROJECT_REACT_DIR
) {
  bindProjectReactForCli(process.env.__NEXT_PRIVATE_BUILD_PROJECT_REACT_DIR)
  delete process.env.__NEXT_PRIVATE_BUILD_PROJECT_REACT_DIR
}

// @ts-expect-error
mod._resolveFilename = function (
  originalResolveFilename: (
    request: string,
    parent: NodeModule | undefined,
    isMain: boolean,
    opts: any
  ) => string,
  requestMap: Map<string, string>,
  request: string,
  parent: NodeModule | undefined,
  isMain: boolean,
  options: any
) {
  // App code resolves from its own location. Redirect only framework imports
  // that would otherwise pick the copy beside a hoisted Next.js installation.
  if (
    projectReactDir &&
    !options?.paths &&
    reactRequest.test(request) &&
    parent?.filename &&
    (parent.filename.startsWith(nextDistPrefix) ||
      (styledJsxPrefix && parent.filename.startsWith(styledJsxPrefix)))
  ) {
    return originalResolveFilename.call(mod, request, parent, isMain, {
      ...options,
      paths: [projectReactDir],
    })
  }

  const hookResolved = requestMap.get(request)
  if (hookResolved) request = hookResolved

  return originalResolveFilename.call(mod, request, parent, isMain, options)

  // We use `bind` here to avoid referencing outside variables to create potential memory leaks.
}.bind(null, resolveFilename, hookPropertyMap)

// @ts-expect-error
// This is a hack to make sure that if a user requires a Next.js module that wasn't bundled
// that needs to point to the rendering runtime version, it will point to the correct one.
// This can happen on `pages` when a user requires a dependency that uses next/image for example.
mod.prototype.require = function (request: string) {
  if (request.endsWith('.shared-runtime')) {
    return originalRequire.call(
      this,
      `next/dist/server/route-modules/pages/vendored/contexts/${path.basename(
        request,
        '.shared-runtime'
      )}`
    )
  }

  return originalRequire.call(this, request)
}
