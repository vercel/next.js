import Link from 'next/link'

export default function Page() {
  return (
    <ul>
      <li>
        <Link href="/приложение" id="to-static">
          static
        </Link>
      </li>
      <li>
        <Link href="/приложение-блог/привет" id="to-dynamic">
          dynamic
        </Link>
      </li>
      <li>
        <Link href="/app-ssg/привет" id="to-prerendered">
          prerendered
        </Link>
      </li>
    </ul>
  )
}
