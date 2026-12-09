// Redact volatile fields so the snapshot is stable across builds:
// - `env` values are randomly generated per build (encryption keys,
//   preview mode ids, build id).
// - `files` and `entrypoint` paths contain content hashes and may
//   differ between webpack and Turbopack.
export function normalizeMiddlewareManifest(
  value: unknown,
  key?: string
): unknown {
  if (key === 'env' && value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, '<redacted>'])
    )
  }
  if (key === 'files') return '<files>'
  if (key === 'entrypoint') return '<entrypoint>'
  if (Array.isArray(value))
    return value.map((v) => normalizeMiddlewareManifest(v))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        normalizeMiddlewareManifest(v, k),
      ])
    )
  }
  return value
}
