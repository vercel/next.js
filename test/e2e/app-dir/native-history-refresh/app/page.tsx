'use client'

import { useRouter } from 'next/navigation'
import { useState } from 'react'

export default function Page() {
  const router = useRouter()
  const [count, setCount] = useState(0)

  return (
    <main>
      <p id="count">count:{count}</p>
      <button id="increment" onClick={() => setCount(count + 1)}>
        Increment
      </button>
      <button id="push-a" onClick={() => history.pushState(null, '', '/?v=a')}>
        Push a
      </button>
      <button id="push-b" onClick={() => history.pushState(null, '', '/?v=b')}>
        Push b
      </button>
      <button id="push-c" onClick={() => history.pushState(null, '', '/?v=c')}>
        Push c
      </button>
      <button id="refresh" onClick={() => router.refresh()}>
        Refresh
      </button>
    </main>
  )
}
