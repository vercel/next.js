import { createElement, type ReactNode } from 'react'

export default function Layout({ children }: { children: ReactNode }) {
  return createElement(
    'html',
    null,
    createElement(
      'body',
      null,
      createElement('p', { id: 'layout' }, 'ts'),
      children
    )
  )
}
