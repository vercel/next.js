'use client'

import Link, { type LinkProps } from 'next/link'
import { useState, type ReactNode } from 'react'

export function LinkAccordion({
  href,
  children,
  prefetch,
}: {
  href: string
  children: ReactNode
  prefetch?: LinkProps['prefetch']
}) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button id="show-link" onClick={() => setOpen(true)}>
        Show link
      </button>
      {open && (
        <Link href={href} prefetch={prefetch}>
          {children}
        </Link>
      )}
    </>
  )
}
