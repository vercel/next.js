import Link from 'next/link'

export const metadata = { title: 'Home' }

export default function Page() {
  return (
    <>
      <Link id="title-first" href="/title-first" prefetch={false}>
        The title resolves before the content
      </Link>
      <Link id="content-first" href="/content-first" prefetch={false}>
        The content resolves before the title
      </Link>
    </>
  )
}
