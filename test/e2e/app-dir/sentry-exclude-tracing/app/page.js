'use client'

import { useEffect, useState } from 'react'

export default function Page() {
  const [ready, setReady] = useState(false)

  useEffect(() => {
    const id = window.requestIdleCallback(
      async () => {
        const { start } = await import('./lazy-client')
        start()
        setReady(true)
      },
      { timeout: 1000 }
    )
    return () => window.cancelIdleCallback(id)
  }, [])

  return ready ? <p id="sentry-ready">Sentry initialized</p> : <p>Loading</p>
}
