'use client'

import { useSearchParams } from 'next/navigation'

export function ClientHole() {
  const searchParams = useSearchParams()
  return <p id="client">{'Query: ' + searchParams?.get('q')}</p>
}
