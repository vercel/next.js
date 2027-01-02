import { Suspense } from 'react'
import { connection } from 'next/server'
import { getNotes } from '../data'

// One row on a wide screen and a column on a narrow one: the placeholder has
// the height of the row, so only a narrow screen moves.
async function Notes() {
  await connection()
  const notes = await getNotes()
  return (
    <div id="notes" style={{ display: 'flex', flexWrap: 'wrap' }}>
      {notes.map((note) => (
        <span key={note} style={{ width: 300 }}>
          {note}
        </span>
      ))}
    </div>
  )
}

export default function Page() {
  return (
    <main>
      <h1>Notes</h1>
      <Suspense fallback={<div style={{ height: 20 }}>Loading notes</div>}>
        <Notes />
      </Suspense>
      <button id="save">Save</button>
    </main>
  )
}
