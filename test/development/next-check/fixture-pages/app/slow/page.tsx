import { Suspense } from 'react'
import { connection } from 'next/server'

// Longer than the time without a change after which a page counts as loaded.
async function Notes() {
  await connection()
  await new Promise((resolve) => setTimeout(resolve, 2500))
  return <p style={{ margin: 0, height: 60 }}>Notes</p>
}

export default function Page() {
  return (
    <main>
      <h1>Slow</h1>
      <Suspense fallback={<p style={{ margin: 0, height: 20 }}>Loading</p>}>
        <Notes />
      </Suspense>
      <button id="save">Save</button>
    </main>
  )
}
