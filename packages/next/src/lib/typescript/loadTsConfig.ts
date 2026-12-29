import { existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

import * as CommentJson from 'next/dist/compiled/comment-json'

export type RelevantCompilerOptions = {
  paths?: Record<string, string[]>
  /** Absolute path for an explicitly configured baseUrl. */
  baseUrl?: string
  /** Absolute directory containing an inherited paths option without baseUrl. */
  pathsBasePath?: string
  incremental?: boolean
  composite?: boolean
}

function resolveConfigDirValue(
  value: string,
  configDir: string,
  rootConfigDir: string
): string {
  return path.resolve(
    configDir,
    value.replace(/\$\{configDir\}/g, rootConfigDir)
  )
}

function resolveConfigFile(candidate: string): string | undefined {
  for (const configPath of [
    candidate,
    candidate.endsWith('.json') ? undefined : candidate + '.json',
  ]) {
    if (configPath && existsSync(configPath) && statSync(configPath).isFile()) {
      return configPath
    }
  }
}

function resolvePackageTsConfig(
  extendsPath: string,
  currentConfigDir: string
): string | undefined {
  const parts = extendsPath.split('/')
  const isPackageRoot = extendsPath.startsWith('@')
    ? parts.length === 2
    : parts.length === 1

  if (!isPackageRoot) {
    return undefined
  }

  try {
    const { resolve } = createRequire(path.join(currentConfigDir, 'noop.js'))
    const packageJsonPath = resolve(extendsPath + '/package.json')
    const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'))
    if (packageJson.exports !== undefined) {
      try {
        const exportedConfig = resolve(extendsPath)
        if (path.extname(exportedConfig) === '.json') {
          return exportedConfig
        }
      } catch {}
    }
    if (typeof packageJson.tsconfig === 'string') {
      return resolveConfigFile(
        path.resolve(path.dirname(packageJsonPath), packageJson.tsconfig)
      )
    }
    return resolveConfigFile(
      path.join(path.dirname(packageJsonPath), 'tsconfig')
    )
  } catch {}
}

function resolveExtends(
  extendsPath: string,
  currentConfigDir: string
): string | undefined {
  // TypeScript accepts backslashes on every platform.
  extendsPath = extendsPath.replace(/\\/g, '/')

  if (
    extendsPath.startsWith('./') ||
    extendsPath.startsWith('../') ||
    path.isAbsolute(extendsPath)
  ) {
    return resolveConfigFile(path.resolve(currentConfigDir, extendsPath))
  }

  const packageConfigPath = resolvePackageTsConfig(
    extendsPath,
    currentConfigDir
  )
  if (packageConfigPath) {
    return packageConfigPath
  }

  const { resolve } = createRequire(path.join(currentConfigDir, 'noop.js'))
  for (const request of [
    extendsPath,
    // The path without an extension can also resolve to a JavaScript file.
    extendsPath + '.json',
    extendsPath + '/tsconfig.json',
  ]) {
    try {
      const resolved = resolve(request)
      if (path.extname(resolved) === '.json') {
        return resolved
      }
    } catch {}
  }
}

function loadTsConfigOptionsRecursive(
  configPath: string,
  visited: Set<string>,
  rootConfigDir: string
): RelevantCompilerOptions {
  const resolvedPath = path.resolve(configPath)

  if (visited.has(resolvedPath) || !existsSync(resolvedPath)) {
    return {}
  }

  const nextVisited = new Set(visited)
  nextVisited.add(resolvedPath)

  const configContent = readFileSync(resolvedPath, 'utf8')
  // TypeScript treats a file that is empty, or only has comments, like an empty
  // object.
  const isEmpty = !configContent.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '').trim()
  const config = isEmpty ? {} : CommentJson.parse(configContent)
  const configDir = path.dirname(resolvedPath)

  let mergedOptions: RelevantCompilerOptions = {}

  if (config.extends) {
    const extendsList = Array.isArray(config.extends)
      ? config.extends
      : [config.extends]

    for (const extendsPath of extendsList) {
      const parentConfigPath = resolveExtends(extendsPath, configDir)
      if (!parentConfigPath) {
        // `tsc` reports this.
        continue
      }
      const parentOptions = loadTsConfigOptionsRecursive(
        parentConfigPath,
        nextVisited,
        rootConfigDir
      )
      mergedOptions = { ...mergedOptions, ...parentOptions }
    }
  }

  const currentOptions = config.compilerOptions ?? {}

  // Carry `incremental`/`composite` through the extends chain. Assign whenever
  // the key is present (not just when truthy) so an explicit `false` in a child
  // config correctly overrides an inherited `true`. `null` unsets the option.
  if (Object.hasOwn(currentOptions, 'incremental')) {
    mergedOptions.incremental = currentOptions.incremental ?? undefined
  }
  if (Object.hasOwn(currentOptions, 'composite')) {
    mergedOptions.composite = currentOptions.composite ?? undefined
  }

  if (Object.hasOwn(currentOptions, 'paths')) {
    mergedOptions.paths = currentOptions.paths
    mergedOptions.pathsBasePath = configDir
  }

  if (
    Object.hasOwn(currentOptions, 'baseUrl') &&
    typeof currentOptions.baseUrl === 'string'
  ) {
    mergedOptions.baseUrl = resolveConfigDirValue(
      currentOptions.baseUrl,
      configDir,
      rootConfigDir
    )
  }

  if (mergedOptions.baseUrl) {
    mergedOptions.pathsBasePath = undefined
  }

  return mergedOptions
}

/**
 * Loads only the tsconfig options Next.js needs outside of the TypeScript API.
 * Paths and baseUrl keep the directory they were declared in while resolving
 * an extends chain, including arrays of extended configs.
 */
export function loadTsConfigOptions(
  configPath: string
): RelevantCompilerOptions {
  const resolvedPath = path.resolve(configPath)
  return loadTsConfigOptionsRecursive(
    resolvedPath,
    new Set(),
    path.dirname(resolvedPath)
  )
}
