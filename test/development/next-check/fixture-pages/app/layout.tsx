import Link from 'next/link'
import type { ReactNode } from 'react'

export default function Root({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ margin: 0, fontFamily: 'sans-serif', lineHeight: '20px' }}>
        <nav style={{ height: 40 }}>
          <Link href="/">Home</Link> <Link href="/list?tag=b">Tag b</Link>
        </nav>
        {children}
      </body>
    </html>
  )
}
