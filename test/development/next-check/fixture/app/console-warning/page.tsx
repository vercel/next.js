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
    // What the page was opened with: a check keeps the fragment it was given.
    if (params.has('hash')) {
      console.warn(`Opened with ${window.location.hash}`)
      return
    }
    console.warn(label ?? 'Warned in the browser')
  }, [])
  return <p>console warning</p>
}
