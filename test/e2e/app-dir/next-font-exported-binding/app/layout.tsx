import type { ReactNode } from 'react'
import { fontClasses } from '../lib/fonts'

export default function Root({ children }: { children: ReactNode }) {
  return (
    <html className={fontClasses}>
      <body>{children}</body>
    </html>
  )
}
