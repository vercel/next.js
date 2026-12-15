'use client'

import { useEffect } from 'react'

export default function Page() {
  useEffect(() => {
    document.title = 'Client title'
  }, [])

  return <h1>Heading before effect</h1>
}
