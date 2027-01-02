'use client'

import { useState } from 'react'

export function GuardCounter() {
  const [count, setCount] = useState(0)

  return (
    <>
      <p id="guard-count">count:{count}</p>
      <button id="guard-increment" onClick={() => setCount(count + 1)}>
        Increment
      </button>
    </>
  )
}
