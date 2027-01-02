import type { ReactNode } from 'react'

export default function DocsLayout({ children }: { children: ReactNode }) {
  return (
    <section id="docs-shell">
      <nav id="docs-nav">Docs Shell</nav>
      {children}
    </section>
  )
}
