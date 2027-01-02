'use client'

import Link from 'next/link'

// The link is in this client component because importing `next/link` in the
// page would add another client import to the ones that are sorted there.
export default function DemoCall() {
  return <Link href="/template-order">demo call</Link>
}
