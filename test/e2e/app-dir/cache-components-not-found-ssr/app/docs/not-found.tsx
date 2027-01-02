import type { Metadata } from 'next'
import Link from 'next/link'

export const metadata: Metadata = {
  title: 'Docs Not Found',
}

export default function DocsNotFound() {
  return (
    <div id="docs-not-found">
      <h1>Missing doc</h1>
      <Link id="docs-back-home" href="/">
        Back to home
      </Link>
    </div>
  )
}
