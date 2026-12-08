import { Suspense } from 'react'
import { Rows } from '../rows'

export default function Page() {
  return (
    <main>
      <Suspense fallback={null}>
        <div style={{ position: 'fixed', top: 0, right: 0 }}>
          <Rows count={2} />
        </div>
      </Suspense>
    </main>
  )
}
