import path from 'path'
import targets from '../switchyard/targets.json'
import { SWITCHYARD_BINARY_ENV } from './switchyard-env'

/**
 * Where `next start --experimental-new-server` gets the Switchyard executable.
 * The launcher only needs a path to a program that speaks the CLI contract in
 * src/server/switchyard/main.go; how that program is produced can change by
 * adding a source here.
 *
 *   override  __NEXT_EXPERIMENTAL_SWITCHYARD_BINARY=<path>
 *             (tests, CI, local builds)
 *   bundled   dist/server/switchyard/switchyard-<os>-<arch>, built locally when
 *             `next` is built with NEXT_BUILD_SWITCHYARD=1
 *   package   @next/swc-<platform>/switchyard-<os>-<arch>, published alongside
 *             the platform's native SWC binary
 */
export type SwitchyardBinary =
  | { source: 'override'; path: string }
  | { source: 'bundled'; path: string }
  | { source: 'package'; path: string }

const HOW_TO_GET_ONE = `Set ${SWITCHYARD_BINARY_ENV} to a switchyard build (\`go build\` in packages/next/src/server/switchyard), or build next with NEXT_BUILD_SWITCHYARD=1, which needs the Go version in that directory's go.mod.`

function swcPackageNames(
  platform: NodeJS.Platform,
  arch: string
): readonly string[] {
  if (platform === 'darwin') {
    return [`@next/swc-darwin-${arch}`]
  }
  if (platform === 'linux') {
    return [`@next/swc-linux-${arch}-gnu`, `@next/swc-linux-${arch}-musl`]
  }
  return []
}

function resolveFromSwcPackage(
  platform: NodeJS.Platform,
  arch: string,
  binaryName: string,
  exists: (path: string) => boolean,
  resolvePackage?: (specifier: string) => string | undefined
): string | undefined {
  if (resolvePackage) {
    for (const pkg of swcPackageNames(platform, arch)) {
      const fromPkg = resolvePackage(`${pkg}/${binaryName}`)
      if (fromPkg && exists(fromPkg)) {
        return fromPkg
      }
    }
    return undefined
  }

  // Static string literals so @vercel/nft traces the installed platform's
  // Switchyard binary (and its package symlinks) into `output: 'standalone'`
  // without tracing `next-swc.*.node`.
  const tryResolve = (fn: () => string): string | undefined => {
    try {
      const resolved = fn()
      return exists(resolved) ? resolved : undefined
    } catch {
      return undefined
    }
  }

  if (platform === 'darwin' && arch === 'arm64') {
    return tryResolve(() =>
      require.resolve(
        /* turbopackOptional: true */ '@next/swc-darwin-arm64/switchyard-darwin-arm64'
      )
    )
  }
  if (platform === 'darwin' && arch === 'x64') {
    return tryResolve(() =>
      require.resolve(
        /* turbopackOptional: true */ '@next/swc-darwin-x64/switchyard-darwin-amd64'
      )
    )
  }
  if (platform === 'linux' && arch === 'arm64') {
    return (
      tryResolve(() =>
        require.resolve(
          /* turbopackOptional: true */ '@next/swc-linux-arm64-gnu/switchyard-linux-arm64'
        )
      ) ??
      tryResolve(() =>
        require.resolve(
          /* turbopackOptional: true */ '@next/swc-linux-arm64-musl/switchyard-linux-arm64'
        )
      )
    )
  }
  if (platform === 'linux' && arch === 'x64') {
    return (
      tryResolve(() =>
        require.resolve(
          /* turbopackOptional: true */ '@next/swc-linux-x64-gnu/switchyard-linux-amd64'
        )
      ) ??
      tryResolve(() =>
        require.resolve(
          /* turbopackOptional: true */ '@next/swc-linux-x64-musl/switchyard-linux-amd64'
        )
      )
    )
  }
  return undefined
}

export function findSwitchyardBinary(
  input: Readonly<{
    env: NodeJS.ProcessEnv
    platform: NodeJS.Platform
    arch: string
    exists: (path: string) => boolean
    resolvePackage?: (specifier: string) => string | undefined
  }>
): SwitchyardBinary | { error: string } {
  if (input.platform === 'win32') {
    return { error: `Switchyard is not supported on Windows yet.` }
  }

  const override = input.env[SWITCHYARD_BINARY_ENV]
  if (override) {
    return input.exists(override)
      ? { source: 'override', path: override }
      : {
          error: `Switchyard: ${SWITCHYARD_BINARY_ENV} points at ${override}, which doesn't exist. ${HOW_TO_GET_ONE}`,
        }
  }

  // Go names architectures differently from Node (`x64` is `amd64`).
  const goarch = new Map(Object.entries(targets.goArch)).get(input.arch)
  const isTarget = targets.targets.some(
    (target) => target.os === input.platform && target.arch === goarch
  )
  if (!goarch || !isTarget) {
    return {
      error: `No Switchyard binary is available for ${input.platform}/${input.arch}. ${HOW_TO_GET_ONE}`,
    }
  }
  const binaryName = targets.binaryName
    .replace('{os}', input.platform)
    .replace('{arch}', goarch)
  const bundled = path.join(__dirname, '..', 'switchyard', binaryName)
  if (input.exists(bundled)) {
    return { source: 'bundled', path: bundled }
  }

  const fromPkg = resolveFromSwcPackage(
    input.platform,
    input.arch,
    binaryName,
    input.exists,
    input.resolvePackage
  )
  if (fromPkg) {
    return { source: 'package', path: fromPkg }
  }

  return {
    error: `This build of Next.js is missing the Switchyard binary for ${input.platform}/${input.arch} (expected ${bundled} or in @next/swc-${input.platform}-${input.arch}*). ${HOW_TO_GET_ONE}`,
  }
}
