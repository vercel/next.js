import type { ReactNode } from 'react'
import Counter from './counter'

export default function RootLayout({
  children,
  modal,
}: {
  children: ReactNode
  modal?: ReactNode
}) {
  return (
    <html lang="en">
      <body>
        <div data-tsx-root="layout">TSX Root Layout</div>
        <Counter />
        {children}
        <div data-tsx-root-modal="">{modal}</div>
      </body>
    </html>
  )
}
