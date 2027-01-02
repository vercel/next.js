import type { ReactNode } from 'react'
import Link from 'next/link'

export default function Root({
  children,
  slot,
}: {
  children: ReactNode
  slot: ReactNode
}) {
  return (
    <html>
      <body>
        <nav>
          <Link href="/" id="link-home">
            Home
          </Link>
          <Link href="/other" id="link-other">
            Other
          </Link>
        </nav>
        <main id="children">{children}</main>
        <aside id="slot">{slot}</aside>
      </body>
    </html>
  )
}
