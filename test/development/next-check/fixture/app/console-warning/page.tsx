'use client'

import { useEffect } from 'react'

export default function Page() {
  useEffect(() => {
    const label = new URLSearchParams(window.location.search).get('label')
    console.warn(label ?? 'Warned in the browser')
  }, [])
  return <p>console warning</p>
}
