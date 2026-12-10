'use client'

import { useEffect } from 'react'

export default function Page() {
  useEffect(() => {
    throw new Error('Thrown in the browser')
  }, [])
  return <p>client error</p>
}
