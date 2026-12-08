import { Suspense } from 'react'
import { connection } from 'next/server'

const ROWS = 14

async function Row({ index }: { index: number }) {
  await connection()
  await new Promise((resolve) => setTimeout(resolve, 500 + index * 150))
  return (
    <div id={`row-${index}`} style={{ height: 40 }}>
      Row {index}
    </div>
  )
}

// A list where every row has its own `id`, so no two boundaries share a
// fallback and a parent.
export default function Page() {
  return (
    <main>
      {Array.from({ length: ROWS }, (_, index) => (
        <div key={index} id={`item-${index}`}>
          <Suspense fallback={<div className="row" style={{ height: 20 }} />}>
            <Row index={index} />
          </Suspense>
        </div>
      ))}
    </main>
  )
}
