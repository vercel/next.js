import { DEFAULT_SEGMENT_KEY } from '../../segment'
import { InvariantError } from '../../invariant-error'
import type {
  LoaderTree,
  ParallelRoutes,
} from '../../../../server/lib/app-dir-module'

/**
 * Checks the {@link ParallelRoutes} invariants in development: `children`
 * (if present) is at index 0, and no slot key is duplicated. Runs once per
 * segment as part of `parseLoaderTree`. This is a no-op in production builds.
 */
function assertParallelRoutesInvariant(parallelRoutes: ParallelRoutes): void {
  if (process.env.NODE_ENV !== 'production') {
    for (let i = 0; i < parallelRoutes.length; i++) {
      const key = parallelRoutes[i][0]
      if (i > 0 && key === 'children') {
        throw new InvariantError(
          `Expected the "children" parallel route to be at index 0 of the loader tree, but found it at index ${i}.`
        )
      }
      for (let j = 0; j < i; j++) {
        if (parallelRoutes[j][0] === key) {
          throw new InvariantError(
            `Expected parallel route keys to be unique in the loader tree, but found duplicate key "${key}".`
          )
        }
      }
    }
  }
}

/**
 * Returns the `children` parallel route subtree, if any. Relies on the
 * invariant that `children` is always at index 0 (checked in development by
 * `parseLoaderTree`).
 */
export function getChildrenParallelRoute(
  parallelRoutes: ParallelRoutes
): LoaderTree | undefined {
  const first = parallelRoutes[0]
  return first !== undefined && first[0] === 'children' ? first[1] : undefined
}

export function parseLoaderTree(tree: LoaderTree) {
  const [segment, parallelRoutes, modules, staticSiblings] = tree
  assertParallelRoutesInvariant(parallelRoutes)
  const { layout, template } = modules
  let { page } = modules
  // a __DEFAULT__ segment means that this route didn't match any of the
  // segments in the route, so we should use the default page
  page = segment === DEFAULT_SEGMENT_KEY ? modules.defaultPage : page

  const conventionPath = layout?.[1] || template?.[1] || page?.[1]

  return {
    page,
    segment,
    modules,
    /* it can be either layout / template / page */
    conventionPath,
    parallelRoutes,
    staticSiblings,
  }
}
