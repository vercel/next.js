import { Suspense } from 'react'
import { Later, Rows, RowsFallback } from '../rows'

// The outer fallback is replaced by the inner fallback, then by the content.
export default function Page() {
  return (
    <main>
      <Suspense fallback={<RowsFallback count={1} />}>
        <Later>
          <Suspense fallback={<RowsFallback count={3} />}>
            <Rows count={2} />
          </Suspense>
        </Later>
      </Suspense>
    </main>
  )
}
