'use client'

import { useEffect } from 'react'

export default function Page() {
  useEffect(() => {
    // Only a browser that was given the session gets this far.
    console.warn('Warned behind the sign-in')
  }, [])
  return <p>Signed in</p>
}
