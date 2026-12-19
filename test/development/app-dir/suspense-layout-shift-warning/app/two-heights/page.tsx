import { Suspense } from 'react'
import { Rows, RowsFallback, wait } from '../rows'

// Two boundaries with different heights that reveal in the same frame: both
// wait for the same timer, so their content is sent together.
export default function Page() {
  const together = wait()
  return (
    <main>
      <Suspense fallback={<RowsFallback count={1} />}>
        <Rows count={2} after={together} />
      </Suspense>
      <Suspense fallback={<RowsFallback count={1} />}>
        <Rows count={3} after={together} />
      </Suspense>
    </main>
  )
}
