import type { Metadata } from 'next'
import Link from 'next/link'
import type { ReactNode } from 'react'
import { LinkAccordion } from '../components/link-accordion'

export const metadata: Metadata = {
  title: {
    template: '%s | Announcer',
    default: 'Announcer',
  },
}

export default function Root({ children }: { children: ReactNode }) {
  return (
    <html>
      <body>
        {children}
        <hr />
        <nav>
          <Link href="/static" prefetch={false} id="to-static">
            /static
          </Link>
          <br />
          <Link href="/async" prefetch={false} id="to-async">
            /async
          </Link>
          <br />
          <Link href="/same-a" prefetch={false} id="to-same-a">
            /same-a
          </Link>
          <br />
          <Link href="/same-b" prefetch={false} id="to-same-b">
            /same-b
          </Link>
          <br />
          <LinkAccordion href="/prefetched">/prefetched</LinkAccordion>
        </nav>
      </body>
    </html>
  )
}
