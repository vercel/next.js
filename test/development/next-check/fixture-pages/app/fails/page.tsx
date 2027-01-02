'use client'

import { useEffect, useState } from 'react'

// Answers 200, and then an error takes the place of the page.
export default function Page() {
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(true), [])
  if (failed) throw new Error('No notes')
  return <h1>Notes</h1>
}
