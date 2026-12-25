import type { ReactNode } from 'react'
import './shared.css'
import './template.css'

export default function Template({ children }: { children: ReactNode }) {
  return <div className="template">{children}</div>
}
