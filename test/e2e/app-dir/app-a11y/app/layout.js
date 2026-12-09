import Link from 'next/link'

export default function Layout({ children }) {
  return (
    <html>
      <body>
        {children}
        <hr />
        <Link href="/page-with-h1" id="page-with-h1">
          /page-with-h1
        </Link>
        <br />
        <Link href="/page-with-title" id="page-with-title">
          /page-with-title
        </Link>
        <br />
        <Link
          href="/page-with-streamed-title"
          id="page-with-streamed-title"
          prefetch={false}
        >
          /page-with-streamed-title
        </Link>
        <br />
        <Link
          href="/page-with-effect-title"
          id="page-with-effect-title"
          prefetch={false}
        >
          /page-with-effect-title
        </Link>
        <br />
        <Link href="/noop-layout/page-1" id="noop-layout-page-1">
          /noop-layout/page-1
        </Link>
        <br />
        <Link href="/noop-layout/page-2" id="noop-layout-page-2">
          /noop-layout/page-2
        </Link>
        <br />
      </body>
    </html>
  )
}
