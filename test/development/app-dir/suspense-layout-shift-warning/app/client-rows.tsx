'use client'

/** The rows of `Rows`, rendered in the browser instead of streamed. */
export default function ClientRows() {
  return (
    <ul id="rows" style={{ margin: 0, padding: 0, listStyle: 'none' }}>
      <li style={{ height: 100 }}>Row 1</li>
      <li style={{ height: 100 }}>Row 2</li>
    </ul>
  )
}
