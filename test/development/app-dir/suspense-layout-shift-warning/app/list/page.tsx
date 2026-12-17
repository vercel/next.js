import { Suspense } from 'react'
import { connection } from 'next/server'

async function Stock({ item }: { item: number }) {
  await connection()
  await new Promise((resolve) => setTimeout(resolve, 1500))
  return (
    <p id={`stock-${item}`} style={{ margin: 0, height: 40 }}>
      In stock
    </p>
  )
}

// Each item streams its own line, and each line is taller than its fallback.
export default function Page() {
  return (
    <main>
      {[1, 2, 3].map((item) => (
        <article key={item}>
          <Suspense
            fallback={<p className="stock" style={{ margin: 0, height: 20 }} />}
          >
            <Stock item={item} />
          </Suspense>
          <button className="add" style={{ display: 'block', height: 30 }}>
            Add
          </button>
        </article>
      ))}
    </main>
  )
}
