/* global __webpack_share_scopes__ */

export function getProviderVersions() {
  // Inspect the scope the host actually passed to the webpack container.
  const scope = __webpack_share_scopes__.default
  return [
    'shared-value',
    'unversioned-value',
    'pinned-value',
    'named-provider',
    'local-provider',
  ].map((key) =>
    Object.keys(scope[key] || {})
      .sort()
      .join(',')
  )
}
