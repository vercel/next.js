import { Suspense } from 'react'
import { connection } from 'next/server'

async function Account() {
  await connection()
  return (
    <section style={{ height: 200, paddingTop: 40, boxSizing: 'border-box' }}>
      <h2 style={{ margin: 0 }}>Your account</h2>
      <a href="/steady" style={{ marginLeft: 12 }}>
        Basket (2)
      </a>
      <p style={{ margin: 0 }}>2026</p>
    </section>
  )
}

// The content takes the same space as the fallback, so nothing around it
// moves. What both show lands elsewhere.
export default function Page() {
  return (
    <main>
      <Suspense
        fallback={
          <section style={{ height: 200 }}>
            <h2 style={{ margin: 0 }}>Your account</h2>
            <a href="/steady">Basket</a>
            <p style={{ margin: 0 }}>2026</p>
          </section>
        }
      >
        <Account />
      </Suspense>
    </main>
  )
}
