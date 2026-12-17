import { intersects } from 'semver'

/**
 * Whether the project's declared `eslint` specifier can already resolve to a
 * version allowed by `eslint-config-next`'s `eslint` peer range, so the
 * upgrade doesn't need to rewrite it.
 *
 * Specifiers semver can't parse (e.g. `latest`, `npm:…`, `workspace:*`, git
 * or file URLs) are reported as not satisfying, so they keep being bumped:
 * `next-lint-to-eslint-cli` can't migrate a package.json with such a
 * specifier.
 */
export function eslintSpecifierSatisfiesPeer(
  specifier: string,
  peerRange: string
): boolean {
  try {
    return intersects(specifier, peerRange, { includePrerelease: true })
  } catch {
    return false
  }
}
