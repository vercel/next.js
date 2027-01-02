import { Suspense } from 'react'

// More than React's default progressive chunk size (12,800 bytes) comes before
// the boundary, which React would otherwise outline to the end of the body.
const filler = 'x'.repeat(20000)

export default function Page() {
  return (
    <main>
      <p>{filler}</p>
      <Suspense fallback={<p>loading</p>}>
        <section id="after-large-shell">{'y'.repeat(2000)}</section>
      </Suspense>
    </main>
  )
}
