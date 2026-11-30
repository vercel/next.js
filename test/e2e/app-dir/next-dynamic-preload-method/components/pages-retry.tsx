import { useState } from 'react'
import dynamic from 'next/dynamic'

let attempts = 0

// The Pages Router passes `error` and `retry` to the loading component, and
// `retry` must still re-run a loader that failed when it was preloaded.
const RetryMe = dynamic(
  () => {
    attempts++
    if (attempts === 1) {
      return Promise.reject(new Error('first attempt fails'))
    }
    return import('./retry-me')
  },
  {
    ssr: false,
    loading: ({ error, retry }) =>
      error ? (
        <button id="retry" onClick={retry}>
          retry
        </button>
      ) : null,
  }
)

export function PagesRetry() {
  const [error, setError] = useState<string | null>(null)
  const [mounted, setMounted] = useState(false)

  return (
    <>
      <button
        id="preload-retry"
        onClick={() => {
          RetryMe.preload().catch((err: Error) => setError(err.message))
        }}
      >
        preload retry
      </button>
      <button id="mount-retry" onClick={() => setMounted(true)}>
        mount retry
      </button>
      {error ? <p id="retry-error">{error}</p> : null}
      {mounted ? <RetryMe /> : null}
    </>
  )
}
