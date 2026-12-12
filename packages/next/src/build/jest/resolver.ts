import { existsSync } from 'fs'
import { isBuiltin } from 'module'
import path from 'path'

import { loadTsConfigOptions } from '../../lib/typescript/loadTsConfig'
import {
  getJestResolverConfig,
  type JestResolverConfig,
} from './jest-resolver-config'

type MaybePromise<T> = T | Promise<T>

type ResolverOptions = {
  basedir: string
  defaultResolver: (
    request: string,
    options: ResolverOptions
  ) => MaybePromise<string>
  rootDir?: string
  [key: string]: unknown
}

type Resolver = (
  request: string,
  options: ResolverOptions
) => MaybePromise<string>

type PathEntry = [string, string[]]

const sortedPathsCache = new WeakMap<Record<string, string[]>, PathEntry[]>()
const resolverConfigCache = new Map<string, JestResolverConfig>()

function getSortedPaths(paths: Record<string, string[]>): PathEntry[] {
  const cached = sortedPathsCache.get(paths)
  if (cached) return cached

  const sorted = Object.entries(paths).sort(([a], [b]) => {
    const aWildcardIndex = a.indexOf('*')
    const bWildcardIndex = b.indexOf('*')
    if (aWildcardIndex === -1 || bWildcardIndex === -1) {
      if (aWildcardIndex === bWildcardIndex) return 0
      return aWildcardIndex === -1 ? -1 : 1
    }
    if (aWildcardIndex !== bWildcardIndex) {
      return bWildcardIndex - aWildcardIndex
    }
    return 0
  })

  sortedPathsCache.set(paths, sorted)
  return sorted
}

function loadResolverConfig(rootDir: string): JestResolverConfig {
  for (const filename of ['tsconfig.json', 'jsconfig.json']) {
    const configPath = path.join(rootDir, filename)
    if (existsSync(configPath)) {
      const { baseUrl, paths, pathsBasePath } = loadTsConfigOptions(configPath)
      return {
        baseUrl: baseUrl ?? pathsBasePath,
        isImplicit: !baseUrl,
        paths,
      }
    }
  }
  return {}
}

function getResolverConfig(
  rootDir: string,
  basedir: string
): JestResolverConfig {
  const configured = getJestResolverConfig(rootDir, basedir)
  if (configured) return configured

  const cached = resolverConfigCache.get(rootDir)
  if (cached) return cached

  const config = loadResolverConfig(rootDir)
  resolverConfigCache.set(rootDir, config)
  return config
}

function isRelativeOrAbsolute(request: string): boolean {
  return (
    request === '.' ||
    request === '..' ||
    request.startsWith('./') ||
    request.startsWith('../') ||
    request.startsWith('.\\') ||
    request.startsWith('..\\') ||
    path.isAbsolute(request) ||
    /^[A-Za-z]:[\\/]/.test(request)
  )
}

function isNodeModulesPath(basedir: string): boolean {
  return basedir
    .replace(/\\/g, '/')
    .toLowerCase()
    .split('/')
    .includes('node_modules')
}

function matchPath(pattern: string, request: string): string[] | null {
  const wildcardIndex = pattern.indexOf('*')
  if (wildcardIndex === -1) {
    return pattern === request ? [] : null
  }
  if (pattern.indexOf('*', wildcardIndex + 1) !== -1) {
    return null
  }

  const prefix = pattern.slice(0, wildcardIndex)
  const suffix = pattern.slice(wildcardIndex + 1)
  if (
    request.length < prefix.length + suffix.length ||
    !request.startsWith(prefix) ||
    !request.endsWith(suffix)
  ) {
    return null
  }

  return [request.slice(prefix.length, request.length - suffix.length)]
}

function getFallbackResolver(
  config: JestResolverConfig,
  options: ResolverOptions,
  rootDir: string,
  async: boolean
): Resolver {
  if (!config.resolver) return options.defaultResolver

  const resolver = config.resolver.replace(/<rootDir>/g, rootDir)
  const resolverPath =
    path.isAbsolute(resolver) || resolver.startsWith('.')
      ? require.resolve(path.resolve(rootDir, resolver))
      : require.resolve(resolver, { paths: [rootDir] })
  if (resolverPath === __filename) return options.defaultResolver

  const loadedResolver = require(resolverPath)
  if (async && typeof loadedResolver?.async === 'function') {
    return loadedResolver.async
  }
  if (typeof loadedResolver?.sync === 'function') return loadedResolver.sync
  if (typeof loadedResolver === 'function') {
    if (async) return loadedResolver
    if (loadedResolver.constructor.name === 'AsyncFunction') {
      return options.defaultResolver
    }
    return loadedResolver
  }
  if (!async && typeof loadedResolver?.async === 'function') {
    return options.defaultResolver
  }

  throw new Error(`Custom Jest resolver at ${resolverPath} is invalid`)
}

function getResolutionCandidates(
  request: string,
  config: JestResolverConfig,
  basedir: string
): string[] {
  if (
    !config.baseUrl ||
    isBuiltin(request) ||
    request.startsWith('node:') ||
    isRelativeOrAbsolute(request) ||
    isNodeModulesPath(basedir)
  ) {
    return [request]
  }

  const candidates: string[] = []
  // TypeScript uses only the best matching pattern (exact, then longest
  // prefix); do not fall through to a broader wildcard when its targets miss.
  for (const [pattern, targets] of getSortedPaths(config.paths ?? {})) {
    const captures = matchPath(pattern, request)
    if (!captures) continue

    for (const target of targets) {
      if (target.endsWith('.d.ts')) continue

      const resolvedTarget = target.replace('*', () => captures[0] ?? '')
      candidates.push(path.resolve(config.baseUrl, resolvedTarget))
    }
    break
  }

  if (!config.isImplicit) {
    // An implicit baseUrl is only the paths substitution base; it must not
    // make every bare import resolve from the tsconfig directory.
    candidates.push(path.resolve(config.baseUrl, request))
  }
  candidates.push(request)
  return candidates
}

function tryResolveSync(
  request: string,
  options: ResolverOptions,
  fallbackResolver: Resolver
): string | undefined {
  try {
    const resolved = fallbackResolver(request, options)
    if (typeof resolved !== 'string') {
      throw new Error('Synchronous resolver returned a Promise')
    }
    return resolved
  } catch {
    return undefined
  }
}

async function tryResolveAsync(
  request: string,
  options: ResolverOptions,
  fallbackResolver: Resolver
): Promise<string | undefined> {
  try {
    return await fallbackResolver(request, options)
  } catch {
    return undefined
  }
}

export function resolve(request: string, options: ResolverOptions): string {
  const rootDir = options.rootDir ?? options.basedir
  const config = getResolverConfig(rootDir, options.basedir)
  const fallbackResolver = getFallbackResolver(config, options, rootDir, false)
  const candidates = getResolutionCandidates(request, config, options.basedir)

  for (const candidate of candidates.slice(0, -1)) {
    const resolved = tryResolveSync(candidate, options, fallbackResolver)
    if (resolved) return resolved
  }

  const resolved = fallbackResolver(request, options)
  if (typeof resolved !== 'string') {
    throw new Error(`Synchronous resolver returned a Promise for ${request}`)
  }
  return resolved
}

export async function resolveAsync(
  request: string,
  options: ResolverOptions
): Promise<string> {
  const rootDir = options.rootDir ?? options.basedir
  const config = getResolverConfig(rootDir, options.basedir)
  const fallbackResolver = getFallbackResolver(config, options, rootDir, true)
  const candidates = getResolutionCandidates(request, config, options.basedir)

  for (const candidate of candidates.slice(0, -1)) {
    const resolved = await tryResolveAsync(candidate, options, fallbackResolver)
    if (resolved) return resolved
  }

  return fallbackResolver(request, options)
}

module.exports = { sync: resolve, async: resolveAsync }
