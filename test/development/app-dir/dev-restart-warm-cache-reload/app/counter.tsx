'use client'

import { useState } from 'react'

export function Counter({ label }: { label: string }) {
  const [count, setCount] = useState(0)
  return (
    <button type="button" id="counter" onClick={() => setCount(count + 1)}>
      {label} ({process.env.NEXT_PUBLIC_RESTART_VALUE}): {count}
    </button>
  )
}
