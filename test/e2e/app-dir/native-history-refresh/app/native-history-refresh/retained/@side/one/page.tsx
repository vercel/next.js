import { Suspense } from 'react'
import {
  ServerData,
  type SearchParams,
} from '../../../../../components/server-data'

export default function Side({ searchParams }: { searchParams: SearchParams }) {
  return (
    <Suspense fallback={null}>
      <ServerData name="side" searchParams={searchParams} />
    </Suspense>
  )
}
