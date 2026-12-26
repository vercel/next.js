import Link from 'next/link'

export default function GroupAPage() {
  return (
    <div>
      <h1>Group A</h1>
      <Link id="go-missing" href="/missing">
        Go to Missing
      </Link>
    </div>
  )
}
