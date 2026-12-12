import * as React from 'react'

export default function Layout({ children, sidebar }) {
  return (
    <React.Suspense fallback="layout">
      {children}
      {sidebar}
    </React.Suspense>
  )
}
