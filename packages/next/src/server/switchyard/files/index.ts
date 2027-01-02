import compression from 'next/dist/compiled/compression'
import type { NextConfigRuntime } from '../../config-shared'
import type { StaticAssetMeta } from '../../serve-static'
import type { Asset, Folder } from '../contracts/table.generated'

// The compression middleware's own choice of what it compresses. Its default
// filter only reads the Content-Type header.
const {
  filter,
}: {
  filter(req: object, res: { getHeader(name: string): unknown }): boolean
} = compression

/**
 * The build files Switchyard answers, taken from the index the Node server
 * answers them from, so that both send the same headers.
 */
export function buildFiles(
  config: Pick<NextConfigRuntime, 'basePath' | 'compress'>,
  root: string,
  index: ReadonlyMap<string, StaticAssetMeta>
): Folder[] {
  const entries: Record<string, Asset> = {}
  let folder: Folder | undefined
  for (const [pathname, asset] of index) {
    // Public files and service workers have other cache rules.
    if (!asset.isImmutable) continue
    const name = pathname.slice('/_next/static/'.length)
    // Only names with identical URL and disk spellings. Never decode a
    // request into a filename or normalize it before lookup.
    if (
      !name
        .split('/')
        .every((part) => /^[a-zA-Z0-9_~-][a-zA-Z0-9._~-]*$/.test(part))
    )
      continue
    const { contentType, cacheControl, lastModified, etag } = asset
    folder ??= { root, cacheControl, entries }
    entries[config.basePath + pathname] = {
      name,
      contentType,
      lastModified,
      etag,
      compressible:
        config.compress !== false &&
        filter({}, { getHeader: () => contentType }),
    }
  }
  return folder ? [folder] : []
}
