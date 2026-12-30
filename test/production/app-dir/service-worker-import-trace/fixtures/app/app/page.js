'use client'

import { useEffect } from 'react'

export default function Page() {
  useEffect(() => {
    navigator.serviceWorker.register(new URL('../lib/sw.js', import.meta.url))
  }, [])
  return <p>hello world</p>
}
