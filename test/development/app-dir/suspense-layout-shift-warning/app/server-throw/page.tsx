import { Suspense } from 'react'
import { RowsFallback } from '../rows'
import { BrowserOnlyRows } from './client'

export default function Page() {
  return (
    <main>
      <Suspense fallback={<RowsFallback count={6} />}>
        <BrowserOnlyRows />
      </Suspense>
    </main>
  )
}
