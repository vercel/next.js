import { Suspense } from 'react'
import { connection } from 'next/server'
import { getNotes } from '../data'

async function Notes() {
  await connection()
  const notes = await getNotes()
  return <div style={{ height: 3000 }}>{notes.join(', ')}</div>
}

// Nothing moves on a phone, where a scrollbar takes no width.
export default function Page() {
  return (
    <main style={{ width: 200, margin: '0 auto' }}>
      <h1>Notes</h1>
      <Suspense fallback={<p>Loading notes</p>}>
        <Notes />
      </Suspense>
    </main>
  )
}
