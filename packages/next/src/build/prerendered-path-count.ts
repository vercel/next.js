import type { PrerenderedRoute } from './static-paths/types'

/**
 * Counts the paths that static generation will prerender.
 *
 * Static generation runs one task per path rather than one per route, and a
 * single route can expand into thousands of paths through
 * `generateStaticParams`. Sizing its worker pool by the route count therefore
 * starves the export.
 *
 * The result is only used to relax a worker cap, so this deliberately
 * over-counts instead of reconciling entries: a dynamic route contributes both
 * its own entry and each of its prerendered paths. Counting too many only
 * loosens the cap, while counting too few is the starvation this exists to
 * avoid.
 *
 * @param pages - The routes being exported.
 * @param pathsByPage - Prerendered paths grouped by route, such as the Pages
 *   Router's additional paths and the App Router's static paths.
 * @returns An upper bound on the number of paths to prerender.
 */
export function getPrerenderedPathCount(
  pages: readonly string[],
  ...pathsByPage: ReadonlyArray<
    ReadonlyMap<string, readonly PrerenderedRoute[]>
  >
): number {
  let count = pages.length

  for (const paths of pathsByPage) {
    for (const routes of paths.values()) {
      count += routes.length
    }
  }

  return count
}
