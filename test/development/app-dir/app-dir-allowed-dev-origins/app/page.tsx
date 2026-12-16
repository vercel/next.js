'use client'

import { useState } from 'react'

export default function Page() {
  const [count, setCount] = useState(0)

  return (
    <button id="increment" onClick={() => setCount((value) => value + 1)}>
      Count: {count}
    </button>
  )
}
