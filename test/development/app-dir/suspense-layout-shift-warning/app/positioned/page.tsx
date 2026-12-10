import { Suspense } from 'react'
import { Rows, RowsFallback } from '../rows'

export default function Page() {
  return (
    <main className="positioned">
      {/* A change above the boundary also moves its origin when it reveals. */}
      <style>{`
        .positioned:has(#rows) {
          padding-top: 100px;
        }
      `}</style>
      <Suspense fallback={<RowsFallback count={6} />}>
        <Rows count={2} />
      </Suspense>
      <div id="banner" style={{ position: 'fixed', top: 0, height: 20 }}>
        Banner
      </div>
      <div id="sidebar" style={{ position: 'sticky', top: 0, height: 20 }}>
        Sidebar
      </div>
    </main>
  )
}
