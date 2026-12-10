import { Suspense } from 'react'
import { Rows, RowsFallback } from '../rows'

export default function Page() {
  return (
    <main>
      {/* Allowed on the fallback: this boundary only. */}
      <Suspense
        fallback={
          <div
            id="allowed-fallback"
            data-nextjs-allow-layout-shift="empty for most accounts"
            style={{ height: 300 }}
          />
        }
      >
        <Rows count={2} />
      </Suspense>
      {/* Allowed on an element around boundaries: all of them. */}
      <section data-nextjs-allow-layout-shift="">
        <Suspense fallback={<RowsFallback count={4} />}>
          <Rows count={2} />
        </Suspense>
      </section>
      <Suspense fallback={<div id="not-allowed" style={{ height: 300 }} />}>
        <Rows count={2} />
      </Suspense>
    </main>
  )
}
