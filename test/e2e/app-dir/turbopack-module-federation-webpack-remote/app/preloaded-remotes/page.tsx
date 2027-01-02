'use client'

import { useEffect, useState } from 'react'

export default function Page() {
  const [fallback, setFallback] = useState('loading')
  const [missing, setMissing] = useState('loading')

  useEffect(() => {
    const params = new URLSearchParams(location.search)
    if (params.has('stalled')) {
      // Leave the page-owned tag in the document, including across effect replays.
      if (
        params.has('page-owned') &&
        !document.querySelector('script[data-page-owned]')
      ) {
        const parent =
          params.get('page-owned') === 'body' ? document.body : document.head
        const script = document.createElement('script')
        script.async = true
        script.src = '/stalled-catalog'
        script.dataset.pageOwned = 'true'
        parent.appendChild(script)
      }
      import('stalledCatalog/message').then(
        (remote) => setFallback(remote.message),
        (error: Error) => setFallback(error.message)
      )
      return
    }

    const script = document.createElement('script')
    script.src = '/no-container.js'
    script.onload = () => {
      import('preloadedCatalog/message').then(
        (remote) => setFallback(remote.message),
        (error: Error) => setFallback(error.message)
      )
      import('missingCatalog/message').then(
        () => setMissing('unexpected container'),
        (error: Error) => setMissing(error.message)
      )
    }
    script.onerror = () => setMissing('fixture script failed to load')
    document.head.appendChild(script)
    return () => script.remove()
  }, [])

  return (
    <>
      <p id="fallback">{fallback}</p>
      <p id="missing">{missing}</p>
    </>
  )
}
