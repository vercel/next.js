import { Suspense } from 'react'
import { Rows, RowsFallback } from '../rows'

export default function Page() {
  return (
    <main>
      <Suspense fallback={<RowsFallback count={6} />}>
        <Rows count={2} />
      </Suspense>
    </main>
  )
}
