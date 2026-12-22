import type { Metadata } from 'next'
import Link from 'next/link'

export const metadata: Metadata = {
  title: 'Custom 404 Title',
  description: 'Custom 404 Description',
}

export default function NotFound() {
  return (
    <main id="root-not-found">
      <h1 id="not-found-heading">Root Not Found UI</h1>
      <Link id="back-home" href="/">
        Return home
      </Link>
      <Link id="go-valid" href="/errors/130">
        Go to error 130
      </Link>
    </main>
  )
}
