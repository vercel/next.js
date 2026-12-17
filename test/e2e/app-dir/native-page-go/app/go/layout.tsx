import type { ReactNode } from 'react'

export default function GoSegmentLayout({
  children,
  modal,
}: {
  children: ReactNode
  modal?: ReactNode
}) {
  return (
    <div data-tsx-go-layout="">
      {children}
      <div data-tsx-go-modal="">{modal}</div>
    </div>
  )
}
