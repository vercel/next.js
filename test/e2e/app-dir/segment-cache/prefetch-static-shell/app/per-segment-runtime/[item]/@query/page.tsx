import { Suspense } from 'react'

type Params = { item: string }
type SearchParams = { q?: string }

// Reads URL data (search params), except for the public item.
export default function QuerySlot({
  params,
  searchParams,
}: {
  params: Promise<Params>
  searchParams: Promise<SearchParams>
}) {
  return (
    <section>
      <Suspense fallback={<p>Loading query...</p>}>
        <Query params={params} searchParams={searchParams} />
      </Suspense>
    </section>
  )
}

async function Query({
  params,
  searchParams,
}: {
  params: Promise<Params>
  searchParams: Promise<SearchParams>
}) {
  const { item } = await params
  if (item === 'public') {
    return <p id="query">No query for the public item</p>
  }
  const { q } = await searchParams
  return <p id="query">{`Query for ${item}: ${q ?? 'none'}`}</p>
}
