import type { ReactNode } from 'react'
import { fontClassName } from '../lib/fonts'

export default function Root({ children }: { children: ReactNode }) {
  return (
    <html className={fontClassName}>
      <body>{children}</body>
    </html>
  )
}
