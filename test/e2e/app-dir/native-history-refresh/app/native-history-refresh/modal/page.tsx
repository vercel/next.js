import Link from 'next/link'
import { Suspense } from 'react'
import { ReplaceStateButton } from '../../../components/client'
import { ServerData, type SearchParams } from '../../../components/server-data'

export default function Page({ searchParams }: { searchParams: SearchParams }) {
  return (
    <main id="list">
      <ReplaceStateButton value="changed" />
      <Link prefetch={false} href="/native-history-refresh/modal/items/1">
        Item 1
      </Link>
      <Suspense fallback={null}>
        <ServerData name="list" searchParams={searchParams} />
      </Suspense>
      <div style={{ height: 3000 }} />
    </main>
  )
}
