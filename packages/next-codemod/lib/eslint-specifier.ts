import { minVersion, subset } from 'semver'

/**
 * Whether every version matching the project's declared `eslint` specifier
 * satisfies `eslint-config-next`'s `eslint` peer range, so the upgrade doesn't
 * need to rewrite it.
 *
 * Checking `subset` (without `includePrerelease`) instead of `intersects`
 * ensures two things:
 * - Overlapping ranges such as `^8.57.0 || ^9.0.0` are still bumped before
 *   install so neither peer resolution nor `next-lint-to-eslint-cli` (which
 *   rewrites declarations with `minVersion < 9`) leaves the lockfile stale.
 * - Prerelease pins such as `10.0.0-rc.0` are not treated as satisfying a
 *   stable peer range like `>=9.0.0`, matching package-manager peer checks.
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
    return minVersion(specifier) !== null && subset(specifier, peerRange)
  } catch {
    return false
  }
}
