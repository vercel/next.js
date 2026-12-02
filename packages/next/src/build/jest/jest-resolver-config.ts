import path from 'path'

export type JestResolverConfig = {
  baseUrl?: string
  isImplicit?: boolean
  paths?: Record<string, string[]>
  resolver?: string
}

const resolverConfigs = new Map<string, JestResolverConfig>()
const resolverConfigEnvKey = '__NEXT_JEST_RESOLVER_CONFIG'
let cachedEnvValue: string | undefined
let cachedEnvConfigs: Record<string, JestResolverConfig> = {}

function normalizePath(value: string): string {
  const normalized = path.resolve(value).replace(/\\/g, '/')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function getResolverConfigsFromEnv(): Record<string, JestResolverConfig> {
  const value = process.env[resolverConfigEnvKey]
  if (value === cachedEnvValue) return cachedEnvConfigs

  cachedEnvValue = value
  try {
    const parsed = JSON.parse(value || '{}') as Record<
      string,
      JestResolverConfig
    >
    cachedEnvConfigs = Object.fromEntries(
      Object.entries(parsed).map(([dir, config]) => [
        normalizePath(dir),
        config,
      ])
    )
  } catch {
    cachedEnvConfigs = {}
  }
  return cachedEnvConfigs
}

export function createJestResolverConfig({
  baseUrl,
  isImplicit,
  paths,
  resolver,
}: {
  baseUrl?: string
  isImplicit: boolean
  paths?: Record<string, string[]>
  resolver?: string | null
}): JestResolverConfig {
  const hasPaths = Boolean(paths && Object.keys(paths).length > 0)
  return {
    baseUrl: baseUrl && (hasPaths || !isImplicit) ? baseUrl : undefined,
    isImplicit,
    paths,
    resolver: resolver ?? undefined,
  }
}

export function setJestResolverConfig(
  rootDir: string,
  config: JestResolverConfig
) {
  const key = normalizePath(rootDir)
  resolverConfigs.set(key, config)
  const configs = getResolverConfigsFromEnv()
  configs[key] = config
  process.env[resolverConfigEnvKey] = JSON.stringify(configs)
}

function isSameOrAncestor(parent: string, child: string): boolean {
  const normalizedParent = normalizePath(parent)
  const normalizedChild = normalizePath(child)
  return (
    normalizedChild === normalizedParent ||
    normalizedChild.startsWith(
      normalizedParent.endsWith('/') ? normalizedParent : normalizedParent + '/'
    )
  )
}

function getCustomResolverConfig(
  rootDir: string,
  configs: Record<string, JestResolverConfig>
): JestResolverConfig | undefined {
  const exact = configs[normalizePath(rootDir)]
  if (exact?.resolver) return { resolver: exact.resolver }

  const resolvers = new Set<string>()
  for (const [dir, config] of Object.entries(configs)) {
    if (isSameOrAncestor(rootDir, dir) && config.resolver) {
      resolvers.add(config.resolver)
    }
  }
  if (resolvers.size === 1) {
    return { resolver: resolvers.values().next().value }
  }
  return undefined
}

export function getJestResolverConfig(
  rootDir: string,
  basedir?: string
): JestResolverConfig | undefined {
  const configs = {
    ...getResolverConfigsFromEnv(),
    ...Object.fromEntries(resolverConfigs),
  }

  if (basedir) {
    let matchedDir: string | undefined
    let matchedConfig: JestResolverConfig | undefined
    for (const [dir, config] of Object.entries(configs)) {
      if (
        isSameOrAncestor(dir, basedir) &&
        (!matchedDir || dir.length > matchedDir.length)
      ) {
        matchedDir = dir
        matchedConfig = config
      }
    }
    if (matchedConfig) return matchedConfig
    return getCustomResolverConfig(rootDir, configs)
  }

  const exact = configs[normalizePath(rootDir)]
  if (exact) return exact

  let matchedDir: string | undefined
  let matchedConfig: JestResolverConfig | undefined

  for (const [dir, config] of Object.entries(configs)) {
    if (
      (isSameOrAncestor(dir, rootDir) || isSameOrAncestor(rootDir, dir)) &&
      (!matchedDir || dir.length > matchedDir.length)
    ) {
      matchedDir = dir
      matchedConfig = config
    }
  }

  return matchedConfig
}
