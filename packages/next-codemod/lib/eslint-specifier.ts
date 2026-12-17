import { lt, minVersion, subset } from 'semver'

// `next-lint-to-eslint-cli` rewrites any `eslint` declaration whose
// `minVersion` is below ESLint 9 to `^9` after the install step, without
// running another install. Keeping such a declaration would leave the lockfile
// specifier out of sync with the rewritten package.json.
const LINT_MIGRATION_MIN_ESLINT = '9.0.0'

/**
 * Whether every version matching the project's declared `eslint` specifier
 * satisfies `eslint-config-next`'s `eslint` peer range and starts at ESLint 9,
 * so the upgrade doesn't need to rewrite it.
 *
 * Checking `subset` (without `includePrerelease`) instead of `intersects`
 * ensures two things:
 * - Overlapping ranges such as `^8.57.0 || ^9.0.0` are still bumped before
 *   install so peer resolution and the lint migration never leave the lockfile
 *   stale.
 * - Prerelease pins such as `10.0.0-rc.0` are not treated as satisfying a
 *   stable peer range like `>=9.0.0`, matching package-manager peer checks.
 *
 * Declarations that start below ESLint 9 are also reported as not satisfying,
 * even when a wider peer range (e.g. `^7.23.0 || ^8.0.0 || ^9.0.0` for a
 * Next.js 15 target) would accept them: `next-lint-to-eslint-cli` would
 * rewrite them to `^9` after installation.
 *
 * Specifiers semver can't parse (e.g. `latest`, `npm:…`, `workspace:*`, git
 * or file URLs) or unsatisfiable ranges are reported as not satisfying, so
 * they keep being bumped: `next-lint-to-eslint-cli` can't migrate a
 * package.json with such a specifier.
 */
export function eslintSpecifierSatisfiesPeer(
  specifier: string,
  peerRange: string
): boolean {
  if (!specifier.trim()) {
    return false
  }
  try {
    const min = minVersion(specifier)
    if (min === null || lt(min, LINT_MIGRATION_MIN_ESLINT)) {
      return false
    }
    return subset(specifier, peerRange)
  } catch {
    return false
  }
}
