import Link from 'next/link'
import { useRouter } from 'next/router'
import { useState } from 'react'

export default function Page() {
  const router = useRouter()
  const [showLink, setShowLink] = useState(false)
  return (
    <>
      <p id="index">index</p>
      {/* Not a link, because hovering a link prefetches its route. */}
      <button id="push-a" onClick={() => router.push('/a')}>
        push a
      </button>
      {/* Lets tests control when the link prefetches its route. */}
      <button id="show-link-b" onClick={() => setShowLink(true)}>
        show link to b
      </button>
      {showLink ? (
        <Link href="/b" id="to-b">
          to b
        </Link>
      ) : null}
    </>
  )
}
