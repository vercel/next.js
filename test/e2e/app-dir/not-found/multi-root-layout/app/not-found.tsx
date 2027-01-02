import Link from 'next/link'

export default function NotFound() {
  return (
    <div>
      <h1>Root Not Found</h1>
      <Link id="go-group-a" href="/group-a">
        Go to Group A
      </Link>
    </div>
  )
}
