import type { ReactNode } from 'react'

export default function ScopedFeedLayout({
  children,
  modal,
}: {
  children: ReactNode
  modal: ReactNode
}) {
  return (
    <div id="scoped-feed-layout">
      {children}
      {modal}
    </div>
  )
}
