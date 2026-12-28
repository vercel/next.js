import { Suspense } from 'react'
import { connection } from 'next/server'

type SearchParams = Promise<Record<string, string | string[]>>

async function Query({ searchParams }: { searchParams: SearchParams }) {
  await connection()
  // Entries, so that the order of the keys is visible.
  const entries = Object.entries(await searchParams)
  return (
    <>
      <p id="query">{JSON.stringify(entries)}</p>
      <p id="render-id">{Math.random()}</p>
    </>
  )
}

export default function QueryPage({
  searchParams,
}: {
  searchParams: SearchParams
}) {
  return (
    <Suspense fallback={<p>Loading...</p>}>
      <Query searchParams={searchParams} />
    </Suspense>
  )
}
