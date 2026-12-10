'use client'

import { useEffect } from 'react'

export default function Page() {
  useEffect(() => {
    console.warn('Warned in the browser')
  }, [])
  return <p>console warning</p>
}
