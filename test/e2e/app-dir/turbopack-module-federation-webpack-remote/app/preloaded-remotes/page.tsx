'use client'

import { useEffect, useState } from 'react'

export default function Page() {
  const [fallback, setFallback] = useState('loading')
  const [missing, setMissing] = useState('loading')

  useEffect(() => {
    const params = new URLSearchParams(location.search)
    if (!params.has('stalled')) return

    // Leave the page-owned tag in the document, including across effect replays.
    if (
      params.has('page-owned') &&
      !document.querySelector('script[data-page-owned]')
    ) {
      const script = document.createElement('script')
      script.async = true
      script.src = '/stalled-catalog'
      script.dataset.pageOwned = 'true'
      const parent =
        params.get('page-owned') === 'body' ? document.body : document.head
      parent.appendChild(script)
    }
    import('stalledCatalog/standalone-message').then(
      (remote) => setFallback(remote.message),
      (error: Error) => setFallback(error.message)
    )
  }, [])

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
