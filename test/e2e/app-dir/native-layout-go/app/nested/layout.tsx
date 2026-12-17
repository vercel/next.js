import type { ReactNode } from 'react'

export default function NestedLayout({ children }: { children: ReactNode }) {
  return <div data-tsx-layout="nested">{children}</div>
}
