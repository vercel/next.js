import { Suspense } from 'react'
import { Rows } from '../rows'

export default function Page() {
  return (
    <main>
      <div style={{ minHeight: 200 }}>
        <Suspense fallback={null}>
          <Rows count={2} />
        </Suspense>
      </div>
    </main>
  )
}
