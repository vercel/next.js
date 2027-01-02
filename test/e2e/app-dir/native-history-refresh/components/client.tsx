'use client'

import { useRouter, useSearchParams } from 'next/navigation'
import { useState } from 'react'

export function ReplaceStateButton({ value }: { value: string }) {
  return (
    <button
      id={`replace-${value}`}
      onClick={() => window.history.replaceState(null, '', `?value=${value}`)}
    >
      replaceState {value}
    </button>
  )
}

export function RefreshButton() {
  const router = useRouter()
  return (
    <button id="refresh" onClick={() => router.refresh()}>
      Refresh
    </button>
  )
}

export function Counter() {
  const [count, setCount] = useState(0)
  return (
    <button id="counter" onClick={() => setCount(count + 1)}>
      {count}
    </button>
  )
}

export function ClientSearch() {
  return <p id="client-value">{useSearchParams().get('value')}</p>
}
