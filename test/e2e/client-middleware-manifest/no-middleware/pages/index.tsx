import Link from 'next/link'

export default function Page() {
  return (
    <>
      <p id="index">index</p>
      <Link href="/about" id="to-about">
        to about
      </Link>
    </>
  )
}
