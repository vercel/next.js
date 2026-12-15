import type { ReactNode } from 'react'
import Counter from './counter'

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <div data-tsx-root="layout">TSX Root Layout</div>
        <Counter />
        {children}
      </body>
    </html>
  )
}
