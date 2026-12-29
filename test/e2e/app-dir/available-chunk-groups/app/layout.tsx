import type { ReactNode } from 'react'
import { LayoutClient } from './layout-client'

export default function Root({ children }: { children: ReactNode }) {
  return (
    <html>
      <body>
        <LayoutClient />
        {children}
      </body>
    </html>
  )
}
