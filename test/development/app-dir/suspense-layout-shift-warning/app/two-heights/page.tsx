import { Suspense } from 'react'
import { Rows, RowsFallback } from '../rows'

// Two boundaries with different heights that reveal in the same frame.
export default function Page() {
  return (
    <main>
      <Suspense fallback={<RowsFallback count={1} />}>
        <Rows count={2} />
      </Suspense>
      <Suspense fallback={<RowsFallback count={1} />}>
        <Rows count={3} />
      </Suspense>
    </main>
  )
}
