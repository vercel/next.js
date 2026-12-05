import { Suspense } from 'react'
import { Rows } from '../rows'

export default function Page() {
  return (
    <main>
      <Suspense fallback={null}>
        <Rows count={2} />
      </Suspense>
    </main>
  )
}
