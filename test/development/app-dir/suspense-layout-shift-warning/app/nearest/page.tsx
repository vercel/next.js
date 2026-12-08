import { Suspense } from 'react'
import { Rows, RowsFallback } from '../rows'

// A note and the footer both follow the boundary and move by the same amount.
export default function Page() {
  return (
    <main>
      <Suspense fallback={<RowsFallback count={6} />}>
        <Rows count={2} />
      </Suspense>
      <p id="note" style={{ margin: 0, height: 40 }}>
        Note
      </p>
    </main>
  )
}
