import type { ReactNode } from 'react'

export default function NestedModalOuterLayout({
  children,
  modal,
}: {
  children: ReactNode
  modal: ReactNode
}) {
  return (
    <div id="outer-modal-layout">
      {children}
      {modal}
    </div>
  )
}
