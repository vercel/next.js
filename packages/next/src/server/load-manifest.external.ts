import type { DeepReadonly } from '../shared/lib/deep-readonly'

import { join } from 'path'
import { readFileSync } from 'fs'
import { compileFunction } from 'vm'
import { deepFreeze } from '../shared/lib/deep-freeze'

const sharedCache = new Map<string, unknown>()

/**
 * Load a manifest file from the file system. Optionally cache the manifest in
 * memory to avoid reading the file multiple times using the provided cache or
 * defaulting to a shared module cache. The manifest is frozen to prevent
 * modifications if it is cached.
 *
 * @param path the path to the manifest file
 * @param shouldCache whether to cache the manifest in memory
 * @param cache the cache to use for storing the manifest
 * @returns the manifest object
 */
export function loadManifest(
  path: string,
  shouldCache: boolean,
  cache: Map<string, unknown> | undefined,
  skipParse: true,
  handleMissing?: false
): string
export function loadManifest(
  path: string,
  shouldCache: boolean,
  cache: Map<string, unknown> | undefined,
  skipParse: true,
  handleMissing: boolean
): string | undefined
export function loadManifest<T extends object>(
  path: string,
  shouldCache: false
): T
export function loadManifest<T extends object>(
  path: string,
  shouldCache?: boolean,
  cache?: Map<string, unknown>,
  skipParse?: boolean
): DeepReadonly<T>
export function loadManifest<T extends object>(
  path: string,
  shouldCache?: boolean,
  cache?: Map<string, unknown>,
  skipParse?: boolean,
  handleMissing?: boolean
): DeepReadonly<T | undefined>
export function loadManifest<T extends object>(
  path: string,
  shouldCache: boolean = true,
  cache = sharedCache,
  skipParse = false,
  handleMissing?: boolean
): T | DeepReadonly<T> | string | undefined {
  if (shouldCache && cache.has(path)) {
    return cache.get(path) as T | DeepReadonly<T> | string
  }

  let rawManifest: string

  if (handleMissing) {
    try {
      rawManifest = readFileSync(/* turbopackIgnore: true */ path, 'utf8')
    } catch (err) {
      let result = undefined
      cache.set(path, result)
      return result
    }
  } else {
    rawManifest = readFileSync(/* turbopackIgnore: true */ path, 'utf8')
  }

  let manifest: T | DeepReadonly<T> | string = rawManifest

  if (!skipParse) {
    const parsed = JSON.parse(rawManifest) as T

    // Freeze the manifest so it cannot be modified if we're caching it.
    manifest = shouldCache ? deepFreeze(parsed) : parsed
  }

  if (shouldCache) {
    cache.set(path, manifest)
  }

  return manifest
}

export function evalManifest<T extends object>(
  path: string,
  shouldCache: false
): T
export function evalManifest<T extends object>(
  path: string,
  shouldCache?: true,
  cache?: Map<string, unknown>
): DeepReadonly<T>
export function evalManifest<T extends object>(
  path: string,
  shouldCache?: boolean,
  cache?: Map<string, unknown>,
  handleMissing?: boolean
): DeepReadonly<T | undefined>
export function evalManifest<T extends object>(
  path: string,
  shouldCache: boolean = true,
  cache = sharedCache,
  handleMissing?: boolean
): T | undefined {
  if (shouldCache && cache.has(path)) {
    return cache.get(path) as T
  }

  let content: string
  if (handleMissing) {
    try {
      content = readFileSync(/* turbopackIgnore: true */ path, 'utf8')
    } catch (err) {
      let result = undefined
      cache.set(path, result)
      return result
    }
  } else {
    content = readFileSync(/* turbopackIgnore: true */ path, 'utf8')
  }

  if (content.length === 0) {
    throw new Error('Manifest file is empty')
  }

  // Manifest scripts register themselves on `globalThis` (e.g.
  // `globalThis.__RSC_MANIFEST[page] = ...`). Run the script as the body of a
  // function whose `globalThis` and `process` parameters shadow the real ones,
  // so it writes to `manifestGlobal` instead of the process global.
  //
  // A new V8 context per manifest (`runInNewContext`) would be slower to create
  // and, since the manifest's objects belong to that context's realm, a cached
  // manifest would keep the whole context alive (~145 KB each).
  let manifestGlobal = {}
  compileFunction(content, ['globalThis', 'process'], { filename: path })(
    manifestGlobal,
    { env: { NEXT_DEPLOYMENT_ID: process.env.NEXT_DEPLOYMENT_ID } }
  )

  // Freeze the manifest so it cannot be modified if we're caching it.
  if (shouldCache) {
    manifestGlobal = deepFreeze(manifestGlobal)
    cache.set(path, manifestGlobal)
  }

  return manifestGlobal as T
}

export function evalManifestFromRelativePath<T extends object>({
  projectDir,
  distDir,
  manifest,
  shouldCache,
  cache,
  handleMissing,
}: {
  projectDir: string
  distDir: string
  manifest: string
  shouldCache: boolean
  cache?: Map<string, unknown>
  skipParse?: boolean
  handleMissing?: boolean
}): DeepReadonly<T | undefined> {
  const manifestPath = join(
    /* turbopackIgnore: true */ projectDir,
    distDir,
    manifest
  )
  return evalManifest<T>(manifestPath, shouldCache, cache, handleMissing)
}

export function loadManifestFromRelativePath({
  projectDir,
  distDir,
  manifest,
  shouldCache,
  cache,
  skipParse,
  handleMissing,
}: {
  projectDir: string
  distDir: string
  manifest: string
  shouldCache: boolean
  cache?: Map<string, unknown>
  skipParse: true
  handleMissing?: false | undefined
}): string
export function loadManifestFromRelativePath({
  projectDir,
  distDir,
  manifest,
  shouldCache,
  cache,
  skipParse,
  handleMissing,
}: {
  projectDir: string
  distDir: string
  manifest: string
  shouldCache: boolean
  cache?: Map<string, unknown>
  skipParse: true
  handleMissing: true
}): string | undefined
export function loadManifestFromRelativePath<T extends object>({
  projectDir,
  distDir,
  manifest,
  shouldCache,
  cache,
  skipParse,
  handleMissing,
}: {
  projectDir: string
  distDir: string
  manifest: string
  shouldCache: boolean
  cache?: Map<string, unknown>
  skipParse?: boolean
  handleMissing?: false | undefined
}): DeepReadonly<T>
export function loadManifestFromRelativePath<T extends object>({
  projectDir,
  distDir,
  manifest,
  shouldCache,
  cache,
  skipParse,
  handleMissing,
}: {
  projectDir: string
  distDir: string
  manifest: string
  shouldCache: boolean
  cache?: Map<string, unknown>
  skipParse?: boolean
  handleMissing: true
}): DeepReadonly<T | undefined>
export function loadManifestFromRelativePath<T extends object>({
  projectDir,
  distDir,
  manifest,
  shouldCache,
  cache,
  skipParse,
  handleMissing,
}: {
  projectDir: string
  distDir: string
  manifest: string
  shouldCache: boolean
  cache?: Map<string, unknown>
  skipParse?: boolean
  handleMissing?: boolean
}): DeepReadonly<T | undefined> | string | undefined {
  const manifestPath = join(
    /* turbopackIgnore: true */ projectDir,
    distDir,
    manifest
  )
  return loadManifest<T>(
    manifestPath,
    shouldCache,
    cache,
    skipParse,
    handleMissing
  )
}

export function clearManifestCache(path: string, cache = sharedCache): boolean {
  return cache.delete(path)
}
