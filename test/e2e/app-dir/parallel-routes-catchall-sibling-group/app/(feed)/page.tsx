import Link from 'next/link'

export default function HomePage() {
  return (
    <>
      <h1>Feed home</h1>
      <nav>
        <Link href="/photo/1" id="open-photo">
          Open photo
        </Link>
        <Link href="/about" id="open-about">
          About
        </Link>
        <Link href="/login" id="open-login">
          Login
        </Link>
      </nav>
    </>
  )
}
