import { Suspense } from 'react'
import { Rows } from '../rows'

export default function Page() {
  return (
    <main>
      <style>{`#footer { margin-top: 24px }`}</style>
      <Suspense fallback={null}>
        <Rows count={2} />
      </Suspense>
    </main>
  )
}
