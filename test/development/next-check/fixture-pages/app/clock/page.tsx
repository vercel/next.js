'use client'

import { useEffect, useState } from 'react'

// Always changing, and nothing moves.
export default function Page() {
  const [ticks, setTicks] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setTicks((n) => n + 1), 100)
    return () => clearInterval(timer)
  }, [])
  return <p>Ticks: {ticks}</p>
}
