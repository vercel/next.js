import Link from 'next/link'

export default function Page() {
  return (
    <>
      <p id="index">index</p>
      <Link href="/rewrite-me" id="to-rewrite-me">
        to rewrite-me
      </Link>
    </>
  )
}
