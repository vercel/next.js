'use client'

import { usePathname, useSearchParams } from 'next/navigation'

export function ClientUrl() {
  const pathname = usePathname()
  const tags = useSearchParams().getAll('tag')
  return (
    <p id="client">
      {pathname}:{tags.join(',')}
    </p>
  )
}
