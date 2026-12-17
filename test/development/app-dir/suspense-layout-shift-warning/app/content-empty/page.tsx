import { Suspense } from 'react'
import { NoRows, RowsFallback } from '../rows'

export default function Page() {
  return (
    <main>
      <Suspense fallback={<RowsFallback count={3} />}>
        <NoRows />
      </Suspense>
    </main>
  )
}
