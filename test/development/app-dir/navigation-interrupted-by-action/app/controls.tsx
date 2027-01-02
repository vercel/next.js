'use client'

import { startTransition } from 'react'
import { useRouter } from 'next/navigation'
import { visit } from './actions'

// The updates are scheduled from a timer, because React stops tracking the
// suspended component when an update comes directly from a click.
export function Controls() {
  const router = useRouter()

  return (
    <nav>
      {[1, 2, 3, 4, 5].map((id) => (
        <button
          key={id}
          id={`to-${id}`}
          onClick={() => {
            setTimeout(() => router.push(`/item/${id}`))
          }}
        >
          Item {id}
        </button>
      ))}
      <button
        id="action"
        onClick={() => {
          setTimeout(() => startTransition(() => visit()))
        }}
      >
        Run action
      </button>
    </nav>
  )
}
