'use client'

import type { ReactNode } from 'react'
import './item-shell.css'

export function ItemShell({ children }: { children: ReactNode }) {
  return <div className="item-shell">{children}</div>
}
