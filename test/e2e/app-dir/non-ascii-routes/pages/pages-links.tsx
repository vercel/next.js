import Link from 'next/link'

export default function Page() {
  return (
    <ul>
      <li>
        <Link href="/тест" id="to-static">
          static
        </Link>
      </li>
      <li>
        <Link href="/тест-блог/привет" id="to-dynamic">
          dynamic
        </Link>
      </li>
      <li>
        <Link href="/pages-ssg/привет" id="to-prerendered">
          prerendered
        </Link>
      </li>
    </ul>
  )
}
