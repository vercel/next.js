import { PRERENDER_MANIFEST } from '../constants'
import { normalizeAppPath } from '../router/utils/app-paths'

/**
 * The directory, relative to the server output directory (`.next/server`),
 * that holds the manifests a route loads at runtime.
 *
 * These live in their own tree (`server/manifests`) rather than next to the
 * route's other output
 * (`server/app`, `server/pages`), so that no route can write prerendered output
 * to the same path (e.g. the data of `/blog/prerender-manifest` is
 * `server/pages/blog/prerender-manifest.json`).
 *
 * - For `app`, `page` is the app page, e.g. `/(group)/foo/@slot/page`. All the
 *   app paths that serve the same route (a page and its parallel slots) share
 *   the directory of the normalized route.
 * - For `pages`, `page` must already be `normalizePagePath(route)`, which isn't
 *   idempotent (`/` -> `/index` -> `/index/index`).
 *
 * This must match `app_prerender_manifest_path` and
 * `pages_prerender_manifest_path` in `crates/next-api/src/nft_json.rs`.
 */
export function getPrerenderManifestRouteDir(
  router: 'app' | 'pages',
  page: string
): string {
  if (router === 'app') {
    const route = normalizeAppPath(page).replace(/%5F/g, '_')
    return `manifests/app${route === '/' ? '' : route}`
  }
  return `manifests/pages${page}`
}

/**
 * The path, relative to `.next/server`, of the prerender manifest a route
 * loads at runtime. See `getPrerenderManifestRouteDir`.
 *
 * Like `page_client-reference-manifest.js`, the file is named after the leaf
 * of the route's entry: `page_prerender-manifest.json` for app pages and all
 * Pages Router routes, `route_prerender-manifest.json` for app route handlers.
 * A route segment directory and a manifest file can then only share a path if
 * a route segment is literally named like the manifest file (e.g. routes `/x`
 * and `/x/page_prerender-manifest.json`).
 */
export function getPrerenderManifestRoutePath(
  router: 'app' | 'pages',
  page: string
): string {
  let leaf = 'page'
  if (router === 'app') {
    leaf = page.slice(page.lastIndexOf('/') + 1)
    if (leaf !== 'page' && leaf !== 'route') {
      throw new Error(
        `Invariant: expected an app page ending in /page or /route, got ${page}`
      )
    }
  }
  return `${getPrerenderManifestRouteDir(router, page)}/${leaf}_${PRERENDER_MANIFEST}`
}
