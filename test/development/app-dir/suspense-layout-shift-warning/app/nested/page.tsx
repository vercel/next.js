import { Suspense } from 'react'
import { Later, Rows, RowsFallback } from '../rows'

// The outer fallback is replaced by the inner fallback, then by the content.
export default function Page() {
  return (
    <main>
      <Suspense fallback={<RowsFallback count={2} />}>
        <Later>
          <Suspense fallback={<RowsFallback count={2} />}>
            <Rows count={2} />
          </Suspense>
        </Later>
      </Suspense>
    </main>
  )
}
