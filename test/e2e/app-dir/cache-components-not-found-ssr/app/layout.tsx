import type { Metadata } from 'next'
import type { ReactNode } from 'react'
import { LayoutCounter } from './layout-counter'

export const metadata: Metadata = {
  title: {
    default: 'Site Home',
    template: '%s | Site',
  },
}

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" dir="ltr">
      <body>
        <header id="root-header">
          <LayoutCounter />
        </header>
        {children}
      </body>
    </html>
  )
}
