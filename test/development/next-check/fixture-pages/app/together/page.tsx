'use client'

import { useEffect, useState } from 'react'

// Two things change at once. Only the banner is above what moves: the list is
// in the same row as the heading.
export default function Page() {
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 300)
    return () => clearTimeout(timer)
  }, [])
  return (
    <main
      style={{
        display: 'grid',
        gridTemplateColumns: '150px 1fr',
        alignItems: 'start',
      }}
    >
      <div id="banner" style={{ gridColumn: '1 / 3', height: ready ? 50 : 10 }}>
        {ready && 'Back online'}
      </div>
      <section id="list" style={{ height: ready ? 120 : 60 }}>
        Notes
      </section>
      <h1 style={{ margin: 0 }}>Status</h1>
    </main>
  )
}
