import { Suspense } from 'react'
import { Rows, RowsFallback } from '../rows'

export default function Page() {
  return (
    <main className="mixed-movement">
      {/* Shrink the content above the boundary in the same frame as the
          reveal grows the boundary. The footer moves up overall. */}
      <style>{`
        .mixed-movement .above {
          height: 500px;
        }
        .mixed-movement:has(#rows) .above {
          height: 100px;
        }
      `}</style>
      <div className="above" />
      <Suspense fallback={<RowsFallback count={1} />}>
        <Rows count={2} />
      </Suspense>
    </main>
  )
}
