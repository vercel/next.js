import Link from 'next/link'

export default function Page() {
  return (
    <div>
      <p id="home">home</p>
      <Link href="/404">custom 404 route</Link>
    </div>
  )
}
