'use client'

import { layoutShared } from '../lib/layout-shared'

export function LayoutClient() {
  return <p id="layout-values">{layoutShared}</p>
}
