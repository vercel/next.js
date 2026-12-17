import { Suspense } from 'react'
import { Rows, RowsFallback } from '../rows'

export default function Page() {
  return (
    <main>
      <Suspense fallback={<RowsFallback count={2} />}>
        <Rows count={2} />
      </Suspense>
    </main>
  )
}
