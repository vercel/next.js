import { Suspense } from 'react'
import { getNotes } from '../data'

async function Badge() {
  const notes = await getNotes()
  return (
    <span id="badge" style={{ width: 90 }}>
      {notes.length} notes
    </span>
  )
}

// The fallback is as high as the content, and not as wide.
export default function Page() {
  return (
    <header style={{ display: 'flex' }}>
      <Suspense fallback={<span style={{ width: 30 }}>…</span>}>
        <Badge />
      </Suspense>
      <button id="menu">Menu</button>
    </header>
  )
}
