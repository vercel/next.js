import type { ReactNode } from 'react'
import './shared.css'
import './layout.css'

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <section>
      <h1 className="title">hello layout</h1>
      {children}
    </section>
  )
}
