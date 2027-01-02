'use client'

import { useEffect } from 'react'

export function Greeting() {
  useEffect(() => {
    if (new URLSearchParams(window.location.search).has('readable')) {
      console.warn(`Readable: ${document.cookie}`)
      return
    }
    console.warn('Signed in, in the browser')
  }, [])
  return <p>signed in</p>
}
