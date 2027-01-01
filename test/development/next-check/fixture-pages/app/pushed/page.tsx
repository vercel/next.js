import { Suspense } from 'react'
import { connection } from 'next/server'
import { getNotes } from '../data'

async function Notes() {
  await connection()
  await getNotes()
  return <div style={{ height: 3000 }}>Notes</div>
}

// The button ends up below the window.
export default function Page() {
  return (
    <main>
      <h1>Pushed</h1>
      <Suspense fallback={<div style={{ height: 20 }}>Loading</div>}>
        <Notes />
      </Suspense>
      <button id="save">Save</button>
    </main>
  )
}
