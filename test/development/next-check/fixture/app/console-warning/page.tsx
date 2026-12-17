'use client'

import { useEffect } from 'react'

export default function Page() {
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const label = params.get('label')
    // Drops the hash a check opened the page with.
    if (params.has('replace')) {
      window.history.replaceState(null, '', '/console-warning?replaced')
    }
    console.warn(label ?? 'Warned in the browser')
  }, [])
  return <p>console warning</p>
}
