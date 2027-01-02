import type { ReactNode } from 'react'

export default function NestedModalInnerLayout({
  children,
  modal,
}: {
  children: ReactNode
  modal: ReactNode
}) {
  return (
    <div id="inner-modal-layout">
      {children}
      {modal}
    </div>
  )
}
