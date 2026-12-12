'use client'

import { useState } from 'react'

export default function OtherPage() {
  const [count, setCount] = useState(0)

  return (
    <button id="other-counter" onClick={() => setCount(count + 1)}>
      Other count: {count}
    </button>
  )
}
