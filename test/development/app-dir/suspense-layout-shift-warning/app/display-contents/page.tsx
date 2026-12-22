import { Suspense } from 'react'
import { Rows, RowsFallback } from '../rows'

// The fallback and the content are each wrapped in an element that has no box
// of its own.
export default function Page() {
  return (
    <main>
      <Suspense
        fallback={
          <div className="slot" style={{ display: 'contents' }}>
            <RowsFallback count={6} />
          </div>
        }
      >
        <div style={{ display: 'contents' }}>
          <Rows count={2} />
        </div>
      </Suspense>
    </main>
  )
}
