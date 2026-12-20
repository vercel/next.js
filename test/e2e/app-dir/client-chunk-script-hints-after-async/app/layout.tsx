import { Suspense, type ReactNode } from 'react'

export default function Root({ children }: { children: ReactNode }) {
  return (
    <html>
      <body>
        {/* The layout below reads the request headers. With Cache Components
            that has to happen inside a Suspense boundary. */}
        <Suspense>{children}</Suspense>
      </body>
    </html>
  )
}
