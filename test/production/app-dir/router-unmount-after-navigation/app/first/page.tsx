'use client'

import { useEffect, useState } from 'react'
import { flushSync } from 'react-dom'

export default function Page() {
  const [status, setStatus] = useState('loading')

  useEffect(() => {
    // The parent can still call this after the iframe has moved on to another document.
    Object.assign(window.parent, {
      failFirstDocument: () => flushSync(() => setStatus('failed')),
    })
    setStatus('ready')
  }, [])

  if (status === 'failed') {
    throw new Error('The first document failed')
  }

  return <p>{status}</p>
}
