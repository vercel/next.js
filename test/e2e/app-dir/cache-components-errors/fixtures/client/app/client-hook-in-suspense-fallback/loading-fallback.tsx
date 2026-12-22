'use client'

import { usePathname } from 'next/navigation'

export function LoadingFallback() {
  const pathname = usePathname()
  return <p>Loading {pathname}</p>
}
