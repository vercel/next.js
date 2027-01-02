import type { ReactNode } from 'react'

export default function ScopedDocsLayout({
  children,
}: {
  children: ReactNode
}) {
  return <article id="scoped-docs-layout">{children}</article>
}
