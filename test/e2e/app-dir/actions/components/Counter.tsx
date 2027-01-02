'use client'
import React from 'react'

export function Counter({ onClick }) {
  const [count, setCount] = React.useState(0)
  return (
    <>
      <h1 id="count">{count}</h1>
      <button
        id="increment"
        onClick={async () => {
          // The next invocation may run in a different server instance.
          const newCount = await onClick(count)
          setCount(newCount)
        }}
      >
        +1
      </button>
    </>
  )
}
