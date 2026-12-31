import Link from 'next/link'

export default function Page() {
  return (
    <div>
      <span id="app-page">App Page</span>
      <Link id="link-to-pages" href="/pages">
        To Pages
      </Link>
      <Link id="link-to-root" href="/" prefetch={false}>
        To Root
      </Link>
      <Link id="link-to-pages-index" href="/index" prefetch={false}>
        To Pages Index
      </Link>
    </div>
  )
}
