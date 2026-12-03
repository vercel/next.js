import { isAbsolute, relative } from 'path'
import { fileURLToPath, pathToFileURL } from 'url'

/**
 * Finds the URL of the source map Turbopack emitted for a server chunk, for
 * React's `findSourceMapURL` (registered via
 * `setBundlerFindSourceMapURLImplementation`).
 *
 * Shared by the dev server and the dev validation worker. Both decode Flight
 * payloads with debug info, and React's Flight client attaches the returned URL
 * to each fake stack frame function it caches. Without this lookup
 * `findSourceMapURLDEV` falls back to inlining the whole source map Node.js
 * knows for the script as a `data:` URL, which each cached fake function then
 * keeps alive.
 *
 * Only depends on `distDir`, not on the Turbopack project handle, so it works
 * on any thread.
 *
 * `distDir` must be the resolved path (see `realpathSync`), because the stack
 * frames carry resolved paths.
 */
export function getSourceMapURLFromTurbopack(
  distDir: string,
  scriptNameOrSourceURL: string
): string | null {
  // React invokes this with the raw stack-frame filename, which arrives
  // either as an absolute filesystem path or as a `file:` URL. Anything else
  // (`file:` URLs with a query are eval'd server HMR modules carrying inline
  // source maps, `webpack-internal://`, `node:internal/...`, `<anonymous>`,
  // ...) is not something we have an emitted source map for.
  let scriptPath = scriptNameOrSourceURL
  if (scriptNameOrSourceURL.startsWith('file://')) {
    if (scriptNameOrSourceURL.includes('?')) {
      return null
    }
    try {
      scriptPath = fileURLToPath(scriptNameOrSourceURL)
    } catch {
      return null
    }
  }
  if (!isAbsolute(scriptPath)) {
    return null
  }

  // Only chunks emitted into `distDir` have an on-disk source map to point at.
  const relativePath = relative(distDir, scriptPath)
  if (
    relativePath.startsWith('..') ||
    // On Windows an absolute path on a different drive is returned unchanged
    // rather than as a `..`-prefixed relative path.
    isAbsolute(relativePath)
  ) {
    return null
  }

  // The emitted source map lives next to its chunk with a `.map` suffix (see
  // `SourceMapAsset::path`). Encode through `pathToFileURL` so any special
  // characters in the path are escaped into a well-formed `file:` URL.
  return pathToFileURL(scriptPath + '.map').href
}
