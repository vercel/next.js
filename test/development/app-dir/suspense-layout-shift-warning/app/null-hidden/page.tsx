import { Suspense } from 'react'
import { HiddenField } from '../rows'

export default function Page() {
  return (
    <main>
      <Suspense fallback={null}>
        <HiddenField />
      </Suspense>
    </main>
  )
}
