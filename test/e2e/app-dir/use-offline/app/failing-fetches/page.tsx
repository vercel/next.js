import { Suspense } from 'react'
import { FailingFetchesLinks } from './links'

export default function FailingFetchesPage() {
  return (
    <div id="failing-fetches">
      <h1>Failing fetches</h1>
      <Suspense fallback={null}>
        <FailingFetchesLinks />
      </Suspense>
    </div>
  )
}
