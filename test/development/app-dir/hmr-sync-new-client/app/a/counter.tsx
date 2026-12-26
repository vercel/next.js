'use client'

import { useState } from 'react'

export function Counter() {
  const [count, setCount] = useState(0)
  return (
    <button id="increment" onClick={() => setCount((c) => c + 1)}>
      Count: {count}
    </button>
  )
}
