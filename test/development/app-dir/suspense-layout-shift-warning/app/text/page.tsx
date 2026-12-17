import { Suspense } from 'react'
import { Rows } from '../rows'

// A fallback that is only text has no element to name.
export default function Page() {
  return (
    <main>
      <Suspense fallback="Loading rows…">
        <Rows count={2} />
      </Suspense>
    </main>
  )
}
