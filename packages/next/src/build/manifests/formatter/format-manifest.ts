/**
 * Serializes a manifest that `next build` writes. Production build output is
 * written as compact JSON to keep it small; it's not meant to be read by
 * humans.
 */
export function formatManifest<T extends object>(manifest: T): string {
  return JSON.stringify(manifest)
}
