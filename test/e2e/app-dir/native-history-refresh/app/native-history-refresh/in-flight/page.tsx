import { Suspense } from 'react'
import {
  ClientSearch,
  Counter,
  RefreshButton,
  ReplaceStateButton,
} from '../../../components/client'
import { ServerData, type SearchParams } from '../../../components/server-data'

export default function Page({ searchParams }: { searchParams: SearchParams }) {
  return (
    <>
      <Counter />
      <RefreshButton />
      <ReplaceStateButton value="2" />
      <ReplaceStateButton value="3" />
      <Suspense>
        <ClientSearch />
      </Suspense>
      <Suspense fallback={null}>
        <ServerData name="page" searchParams={searchParams} />
      </Suspense>
    </>
  )
}
