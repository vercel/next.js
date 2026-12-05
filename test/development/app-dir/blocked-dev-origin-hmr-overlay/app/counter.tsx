'use client'

import { useEffect, useState } from 'react'

export function Counter() {
  const [mounted, setMounted] = useState(false)
  const [count, setCount] = useState(0)

  useEffect(() => {
    setMounted(true)
  }, [])

  return (
    <>
      <p id="mounted">{mounted ? 'Hydrated' : 'Server HTML only'}</p>
      <button id="increment" onClick={() => setCount((c) => c + 1)}>
        Clicks: {count}
      </button>
    </>
  )
}
