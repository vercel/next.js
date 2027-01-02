'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

export default function Page() {
  const [isHydrated, setIsHydrated] = useState(false)

  useEffect(() => {
    setIsHydrated(true)
  }, [])

  return isHydrated && <Link href="/third">third</Link>
}
