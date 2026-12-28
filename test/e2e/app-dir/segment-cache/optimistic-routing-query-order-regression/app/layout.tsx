import { ReactNode } from 'react'
import { Controls } from '../components/controls'

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html>
      <body>
        <Controls />
        {children}
        {/* Makes the page scrollable */}
        <div style={{ height: 3000 }} />
      </body>
    </html>
  )
}
