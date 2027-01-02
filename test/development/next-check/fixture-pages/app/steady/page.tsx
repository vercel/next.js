import { Suspense } from 'react'
import { connection } from 'next/server'
import { getNotes } from '../data'

async function Notes() {
  await connection()
  const notes = await getNotes()
  return <div style={{ height: 60 }}>{notes.join(', ')}</div>
}

export default function Page() {
  return (
    <main>
      <h1>Notes</h1>
      <Suspense fallback={<div style={{ height: 60 }}>Loading notes</div>}>
        <Notes />
      </Suspense>
      <button id="save">Save</button>
    </main>
  )
}
