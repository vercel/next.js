import { Suspense, type ReactNode } from 'react'

export default function Root({ children }: { children: ReactNode }) {
  return (
    <html>
      <body>
        <Suspense fallback="Waiting for search parameters">{children}</Suspense>
      </body>
    </html>
  )
}
