'use client'

import { useEffect } from 'react'

export function Greeting() {
  useEffect(() => {
    console.warn('Signed in, in the browser')
  }, [])
  return <p>signed in</p>
}
