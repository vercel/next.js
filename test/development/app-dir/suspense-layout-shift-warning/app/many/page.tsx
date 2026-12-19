import { Suspense } from 'react'
import { connection } from 'next/server'

const ROWS = 100

async function Row({ index }: { index: number }) {
  await connection()
  await new Promise((resolve) => setTimeout(resolve, 500 + index * 20))
  return (
    <div id={`row-${index}`} style={{ height: 40 }}>
      Row {index}
    </div>
  )
}

// A long list where every row has its own boundary and arrives on its own.
export default function Page() {
  return (
    <main>
      {Array.from({ length: ROWS }, (_, index) => (
        <Suspense
          key={index}
          fallback={<div className="row" style={{ height: 20 }} />}
        >
          <Row index={index} />
        </Suspense>
      ))}
    </main>
  )
}
