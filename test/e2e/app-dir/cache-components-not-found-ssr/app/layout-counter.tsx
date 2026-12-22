'use client'

import { useState } from 'react'

export function LayoutCounter() {
  const [count, setCount] = useState(0)
  return (
    <div>
      <span id="layout-counter">{count}</span>
      <button id="inc-counter" onClick={() => setCount((n) => n + 1)}>
        Increment
      </button>
    </div>
  )
}
