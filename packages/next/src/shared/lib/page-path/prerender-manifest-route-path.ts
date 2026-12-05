import { PRERENDER_MANIFEST } from '../constants'
import { normalizeAppPath } from '../router/utils/app-paths'

/**
 * The directory, relative to the server output directory (`.next/server`),
 * that holds the prerender manifest a route loads at runtime.
 *
 * These live in their own tree (`server/manifests`) rather than next to the
 * route's other output
 * (`server/app`, `server/pages`), so that no route can write prerendered output
 * to the same path (e.g. the data of `/blog/prerender-manifest` is
 * `server/pages/blog/prerender-manifest.json`).
 *
 * - For `app`, `page` is the app page, e.g. `/(group)/foo/@slot/page`. All the
 *   app paths that serve the same route (a page and its parallel slots) share
 *   the manifest of the normalized route.
 * - For `pages`, `page` must already be `normalizePagePath(route)`, which isn't
 *   idempotent (`/` -> `/index` -> `/index/index`).
 *
 * This must match `app_prerender_manifest_route_dir` and
 * `pages_prerender_manifest_route_dir` in
 * `crates/next-api/src/nft_json.rs`.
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
 */
export function getPrerenderManifestRoutePath(
  router: 'app' | 'pages',
  page: string
): string {
  return `${getPrerenderManifestRouteDir(router, page)}/${PRERENDER_MANIFEST}`
}
