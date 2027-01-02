import { Suspense } from 'react'
import { connection } from 'next/server'
import { getNotes } from '../data'

async function Notes() {
  await connection()
  const notes = await getNotes()
  return (
    <ul id="notes" style={{ margin: 0 }}>
      {notes.map((note) => (
        <li key={note}>{note}</li>
      ))}
    </ul>
  )
}

export default function Page() {
  return (
    <main>
      <h1>Notes</h1>
      <Suspense fallback={<p style={{ margin: 0 }}>Loading notes</p>}>
        <Notes />
      </Suspense>
      <button id="save">Save</button>
      <p>Below</p>
    </main>
  )
}
