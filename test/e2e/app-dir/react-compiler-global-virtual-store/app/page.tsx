'use client'

import { useState } from 'react'

declare global {
  interface Window {
    staticChildRenders?: number
  }
}

function StaticChild() {
  // Counting renders is a side effect, which the compiler doesn't support.
  'use no memo'
  if (typeof window !== 'undefined') {
    window.staticChildRenders = (window.staticChildRenders ?? 0) + 1
  }
  return <p>static child</p>
}

// Without the React Compiler, updating `count` also re-renders `StaticChild`.
export default function Page() {
  const [count, setCount] = useState(0)
  return (
    <>
      <button id="increment" onClick={() => setCount(count + 1)}>
        {count}
      </button>
      <StaticChild />
    </>
  )
}
