import Link from 'next/link'

export default function NotFound() {
  return (
    <>
      <h1>Root Not Found</h1>

      <div id="timestamp">{Date.now()}</div>
      <Link id="not-found-link-home" href="/">
        Return Home
      </Link>
    </>
  )
}

NotFound.displayName = 'NotFound'
