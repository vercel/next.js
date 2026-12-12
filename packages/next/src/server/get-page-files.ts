import { denormalizePagePath } from '../shared/lib/page-path/denormalize-page-path'
import { normalizePagePath } from '../shared/lib/page-path/normalize-page-path'

export type BuildManifest = {
  devFiles: readonly string[]
  polyfillFiles: readonly string[]
  // The standalone browser runtime that applies React's instruction set when
  // `experimental.externalBrowserRuntime` is enabled. Absent otherwise. There is
  // at most one, so this is a single path rather than a list.
  externalBrowserRuntimeFile?: string
  lowPriorityFiles: readonly string[]
  rootMainFiles: readonly string[]
  // this is a separate field for flying shuttle to allow
  // different root main files per entries/build (ideally temporary)
  // until we can stitch the runtime chunks together safely
  rootMainFilesTree: { [appRoute: string]: readonly string[] }
  pages: {
    '/_app': readonly string[]
    [page: string]: readonly string[]
  }
  // Per-page Turbopack chunk-group bootstrap params: `[chunks, runtimeModuleIds]`
  // tuples. Only Turbopack production builds with the shared runtime have them.
  pagesChunkGroupBootstrapParams?: {
    [page: string]: TurbopackChunkGroupBootstrapParams
  }
  // The chunk-loading global the runtime drains (default "TURBOPACK").
  chunkLoadingGlobal?: string
}

/**
 * A Turbopack chunk-group bootstrap: the chunks to wait for (a path, or an
 * object with a `path`), then the runtime modules to instantiate, in order.
 */
export type TurbopackChunkGroupBootstrapParams = readonly [
  chunks: ReadonlyArray<string | { readonly path: string }>,
  runtimeModuleIds: ReadonlyArray<string | number>,
]

/**
 * The Turbopack shared runtime reads its chunk-group bootstrap from this
 * attribute on its own `<script>` tag (`document.currentScript`), so no inline
 * bootstrap script is needed. The name is defined by the Turbopack browser
 * runtime.
 */
export const TURBOPACK_BOOTSTRAP_ATTRIBUTE = 'data-turbopack-bootstrap'

/**
 * Returns the JSON for the `data-turbopack-bootstrap` attribute: the bootstrap
 * params of the given pages merged into one `[chunks, runtimeModuleIds]` tuple,
 * each list deduplicated in order. The runtime waits for all of the chunks and
 * then instantiates the runtime modules in order (idempotently), so the modules
 * run in the same order as with separate registrations, once the union of the
 * chunks has loaded. Returns undefined when none of the pages have params, e.g.
 * outside Turbopack production builds.
 */
export function getTurbopackBootstrapData(
  buildManifest: BuildManifest,
  pages: readonly string[]
): string | undefined {
  const paramsByPage = buildManifest.pagesChunkGroupBootstrapParams
  if (!paramsByPage) {
    return undefined
  }

  const chunks: Array<string | { readonly path: string }> = []
  const chunkPaths = new Set<string>()
  const runtimeModuleIds = new Set<string | number>()
  let found = false
  for (const page of pages) {
    const params = paramsByPage[page]
    if (!params) continue
    found = true
    for (const chunk of params[0]) {
      const path = typeof chunk === 'string' ? chunk : chunk.path
      if (!chunkPaths.has(path)) {
        chunkPaths.add(path)
        chunks.push(chunk)
      }
    }
    for (const id of params[1]) {
      runtimeModuleIds.add(id)
    }
  }

  return found ? JSON.stringify([chunks, [...runtimeModuleIds]]) : undefined
}

export function getPageFiles(
  buildManifest: BuildManifest,
  page: string
): readonly string[] {
  const normalizedPage = denormalizePagePath(normalizePagePath(page))
  let files = buildManifest.pages[normalizedPage]

  if (!files) {
    console.warn(
      `Could not find files for ${normalizedPage} in .next/build-manifest.json`
    )
    return []
  }

  return files
}
