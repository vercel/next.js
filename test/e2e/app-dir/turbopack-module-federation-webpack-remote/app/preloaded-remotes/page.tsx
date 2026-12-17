'use client'

import { useState } from 'react'

export default function Page() {
  const [fallback, setFallback] = useState('loading')
  const [missing, setMissing] = useState('loading')

  function loadFallback() {
    import('preloadedCatalog/standalone-message').then(
      (remote) => setFallback(remote.message),
      (error: Error) => setFallback(error.message)
    )
  }

  function loadMissing() {
    import('missingCatalog/message').then(
      () => setMissing('unexpected container'),
      (error: Error) => setMissing(error.message)
    )
  }

  return (
    <>
      <button id="load-fallback" onClick={loadFallback}>
        Load with fallback
      </button>
      <button id="load-missing" onClick={loadMissing}>
        Load without fallback
      </button>
      <p id="fallback">{fallback}</p>
      <p id="missing">{missing}</p>
    </>
  )
}
