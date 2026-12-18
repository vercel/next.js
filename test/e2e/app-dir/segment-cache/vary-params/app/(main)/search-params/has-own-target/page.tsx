import { Suspense } from 'react'

/**
 * Page that checks whether a search param is there with `Object.hasOwn()`,
 * and never reads its value.
 *
 * The check should cause the segment to vary on the search params.
 */
export const instant = {
  unstable_samples: [{ searchParams: { foo: '1' } }],
}
export const prefetch = 'partial'

type SearchParams = { foo?: string }

export default async function SearchParamsHasOwnTargetPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>
}) {
  return (
    <div id="search-params-has-own-target-page">
      <Suspense fallback={<div>Loading search params...</div>}>
        <SearchParamsContent searchParams={searchParams} />
      </Suspense>
    </div>
  )
}

async function SearchParamsContent({
  searchParams,
}: {
  searchParams: Promise<SearchParams>
}) {
  const resolvedSearchParams = await searchParams
  const hasFoo = Object.hasOwn(resolvedSearchParams, 'foo')
  return (
    <div data-search-params-content="true">{hasFoo ? 'Has foo' : 'No foo'}</div>
  )
}
