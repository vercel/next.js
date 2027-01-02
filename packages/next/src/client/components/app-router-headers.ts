import type { NEXT_NAV_DEPLOYMENT_ID_HEADER as LibNextNavDeploymentIdHeader } from '../../lib/constants'

export const RSC_HEADER = 'rsc' as const
export const ACTION_HEADER = 'next-action' as const
// TODO: Instead of sending the full router state, we only need to send the
// segment path. Saves bytes. Then we could also use this field for segment
// prefetches, which also need to specify a particular segment.
export const NEXT_ROUTER_STATE_TREE_HEADER = 'next-router-state-tree' as const
export const NEXT_ROUTER_PREFETCH_HEADER = 'next-router-prefetch' as const
// The values of NEXT_ROUTER_PREFETCH_HEADER. A static prefetch can be answered
// from the prerender. It's also how we ask for the legacy prefetch up to the
// loading boundary.
export const NEXT_ROUTER_PREFETCH_STATIC = '1' as const
// A runtime prefetch, rendered with cookies, headers and params, up to the
// stage it names.
export const NEXT_ROUTER_PREFETCH_RUNTIME_PREFETCH = '2' as const
export const NEXT_ROUTER_PREFETCH_RUNTIME_SHELL = '3' as const
export const NEXT_ROUTER_PREFETCH_RUNTIME_NAVIGATION = '4' as const
// This contains the path to the segment being prefetched.
// TODO: If we change next-router-state-tree to be a segment path, we can use
// that instead. Then next-router-prefetch and next-router-segment-prefetch can
// be merged into a single enum.
export const NEXT_ROUTER_SEGMENT_PREFETCH_HEADER =
  'next-router-segment-prefetch' as const
export const NEXT_HMR_REFRESH_HEADER = 'next-hmr-refresh' as const
export const NEXT_URL = 'next-url' as const
export const RSC_CONTENT_TYPE_HEADER = 'text/x-component' as const

// Cookie for the Instant Navigation Testing API. Sent automatically with all
// requests while a navigation lock is held; the server uses its presence to
// render only the shell. Not exposed in production builds by default.
export const NEXT_INSTANT_TEST_COOKIE =
  'next-instant-navigation-testing' as const

export const FLIGHT_HEADERS = [
  RSC_HEADER,
  NEXT_ROUTER_STATE_TREE_HEADER,
  NEXT_ROUTER_PREFETCH_HEADER,
  NEXT_HMR_REFRESH_HEADER,
  NEXT_ROUTER_SEGMENT_PREFETCH_HEADER,
] as const

// Keep in sync with `packages/next/src/lib/constants.ts` (duplicated here so
// client bundles don't import `lib/constants.ts` and `next-minimal-server`
// doesn't trace `app-router-headers.ts`).
export const NEXT_NAV_DEPLOYMENT_ID_HEADER =
  'x-nextjs-deployment-id' as const satisfies typeof LibNextNavDeploymentIdHeader
export const NEXT_RSC_UNION_QUERY = '_rsc' as const

export const NEXT_ROUTER_STALE_TIME_HEADER = 'x-nextjs-stale-time' as const
export const NEXT_DID_POSTPONE_HEADER = 'x-nextjs-postponed' as const
export const NEXT_PRELUDE_METADATA_HEADER = 'x-next-prelude-metadata' as const
export const NEXT_REWRITTEN_PATH_HEADER = 'x-nextjs-rewritten-path' as const
export const NEXT_REWRITTEN_QUERY_HEADER = 'x-nextjs-rewritten-query' as const
export const NEXT_IS_PRERENDER_HEADER = 'x-nextjs-prerender' as const
export const NEXT_ACTION_NOT_FOUND_HEADER = 'x-nextjs-action-not-found' as const
export const NEXT_REQUEST_ID_HEADER = 'x-nextjs-request-id' as const
export const NEXT_HTML_REQUEST_ID_HEADER = 'x-nextjs-html-request-id' as const

// TODO: Should this include nextjs in the name, like the others?
export const NEXT_ACTION_REVALIDATED_HEADER = 'x-action-revalidated' as const
