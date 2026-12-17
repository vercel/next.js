'use client'

import { useEffect, useState } from 'react'

export default function Page() {
  const [fallback, setFallback] = useState('loading')
  const [missing, setMissing] = useState('loading')

  useEffect(() => {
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
