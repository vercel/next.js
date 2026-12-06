import type { ReactNode } from 'react'
import { ItemShell } from '../item-shell'

export default function ItemDetailLayout({
  children,
}: {
  children: ReactNode
}) {
  return <ItemShell>{children}</ItemShell>
}
