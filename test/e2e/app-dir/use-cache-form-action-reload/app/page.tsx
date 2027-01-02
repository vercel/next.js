import Link from 'next/link'

export default function Page() {
  return (
    <main>
      <h1>Use cache form action reload</h1>
      <ul>
        <li>
          <Link href="/inline" id="link-inline">
            Inline directive
          </Link>
        </li>
        <li>
          <Link href="/file" id="link-file">
            File directive
          </Link>
        </li>
      </ul>
    </main>
  )
}
