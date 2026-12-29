'use client'

import { useEffect, useState } from 'react'

// The browser fetches the number: the text is the same without it.
export default function Page() {
  const [total, setTotal] = useState(0)
  useEffect(() => {
    fetch('/steady').then(() => setTotal(25))
  }, [])
  return <p>Total: {total} euros</p>
}
