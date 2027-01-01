import { Suspense } from 'react'
import { LargeList } from '../large-list'

export default function Page() {
  return (
    <Suspense fallback={<p id="fallback">Loading…</p>}>
      <LargeList />
    </Suspense>
  )
}
