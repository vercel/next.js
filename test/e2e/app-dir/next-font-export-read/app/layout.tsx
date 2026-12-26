import type { ReactNode } from 'react'
import { fontClassName, fontVariable } from './fonts'

export default function Root({ children }: { children: ReactNode }) {
  return (
    <html className={fontVariable}>
      <body className={fontClassName}>{children}</body>
    </html>
  )
}
