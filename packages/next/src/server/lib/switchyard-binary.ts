import path from 'path'
import targets from '../switchyard/targets.json'
import { SWITCHYARD_BINARY_ENV } from './switchyard-env'

/**
 * Where `next start --experimental-new-server` gets the Switchyard executable.
 * The launcher only needs a path to a program that speaks the CLI contract in
 * src/server/switchyard/bootstrap/main.go; how that program is produced can
 * change by adding a source here.
 *
 *   override  __NEXT_EXPERIMENTAL_SWITCHYARD_BINARY=<path>
 *             (tests, CI, local builds)
 *   standalone  the build's traced executable in <distDir>/switchyard
 *   bundled   dist/server/switchyard/switchyard-<os>-<arch>, built locally when
 *             `next` is built with NEXT_BUILD_SWITCHYARD=1
 *   package   @next/swc-<platform>/switchyard-<os>-<arch>, published alongside
 *             the platform's native SWC binary
 */
export type SwitchyardBinary =
  | { source: 'override'; path: string }
  | { source: 'standalone'; path: string }
  | { source: 'bundled'; path: string }
  | { source: 'package'; path: string }

const HOW_TO_GET_ONE = `Set ${SWITCHYARD_BINARY_ENV} to a switchyard build (\`go build -o switchyard ./bootstrap\` in packages/next/src/server/switchyard), or build next with NEXT_BUILD_SWITCHYARD=1, which needs the Go version in that directory's go.mod.`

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

function resolvePackage(specifier: string): string | undefined {
  try {
    // Standalone builds explicitly trace the selected binary, rather than
    // making the tracer visit every installed SWC platform package.
    return require.resolve(/* turbopackIgnore: true */ specifier)
  } catch {
    return undefined
  }
}

export function getSwitchyardBinaryName(
  platform: NodeJS.Platform,
  arch: string
): string | undefined {
  // Go names architectures differently from Node (`x64` is `amd64`).
  const goArch = new Map(Object.entries(targets.goArch)).get(arch)
  if (
    !goArch ||
    !targets.targets.some((t) => t.os === platform && t.arch === goArch)
  ) {
    return undefined
  }
  return targets.binaryName.replace('{os}', platform).replace('{arch}', goArch)
}

export function findSwitchyardBinary(
  input: Readonly<{
    env: NodeJS.ProcessEnv
    platform: NodeJS.Platform
    arch: string
    exists: (path: string) => boolean
    standaloneDir?: string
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

  const binaryName = getSwitchyardBinaryName(input.platform, input.arch)
  if (!binaryName) {
    return {
      error: `No Switchyard binary is available for ${input.platform}/${input.arch}. ${HOW_TO_GET_ONE}`,
    }
  }
  if (input.standaloneDir) {
    const standalone = path.join(input.standaloneDir, binaryName)
    return input.exists(standalone)
      ? { source: 'standalone', path: standalone }
      : {
          error: `This standalone build of Next.js is missing the Switchyard binary for ${input.platform}/${input.arch} (expected ${standalone}). ${HOW_TO_GET_ONE}`,
        }
  }

  const bundled = path.join(__dirname, '..', 'switchyard', binaryName)
  if (input.exists(bundled)) {
    return { source: 'bundled', path: bundled }
  }

  const resolve = input.resolvePackage ?? resolvePackage
  for (const pkg of swcPackageNames(input.platform, input.arch)) {
    const fromPkg = resolve(`${pkg}/${binaryName}`)
    if (fromPkg && input.exists(fromPkg)) {
      return { source: 'package', path: fromPkg }
    }
  }

  return {
    error: `This build of Next.js is missing the Switchyard binary for ${input.platform}/${input.arch} (expected ${bundled} or in @next/swc-${input.platform}-${input.arch}*). ${HOW_TO_GET_ONE}`,
  }
}
