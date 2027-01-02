import Link from 'next/link'
import type { ReactNode } from 'react'

export default function Root({ children }: { children: ReactNode }) {
  return (
    <html>
      <body>
        <header>
          <Link id="next-link" href="/#section" prefetch={false}>
            Next Link
          </Link>{' '}
          <a id="native-link" href="/#section">
            Native anchor
          </a>
        </header>
        {children}
      </body>
    </html>
  )
}
