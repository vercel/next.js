import type { ReactNode } from 'react'
import { GuardCounter } from './guard-counter'

export default function Root({ children }: { children: ReactNode }) {
  return (
    <html>
      <body>
        <GuardCounter />
        {children}
      </body>
    </html>
  )
}
