import type { ReactNode } from 'react'
import './dep.css'
import './ctx.css'
import './gone.css'

export default function Root({ children }: { children: ReactNode }) {
  return (
    <html>
      <body>{children}</body>
    </html>
  )
}
