'use client'

import { useEffect, useState } from 'react'

// A notice that comes and goes: what is under it ends where it started.
export default function Page() {
  const [shown, setShown] = useState(false)
  useEffect(() => {
    const timers = [
      setTimeout(() => setShown(true), 300),
      setTimeout(() => setShown(false), 600),
    ]
    return () => timers.forEach(clearTimeout)
  }, [])
  return (
    <main>
      {shown && <div style={{ height: 40 }}>Saving</div>}
      <h1 style={{ margin: 0 }}>Status</h1>
    </main>
  )
}
