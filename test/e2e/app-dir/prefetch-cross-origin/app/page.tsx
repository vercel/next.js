import Link from 'next/link'

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const q = await searchParams
  const href = `/t/${q.tag || 'news'}`
  return (
    <Link id="target" href={href} prefetch={q.off ? false : undefined}>
      Continue
    </Link>
  )
}
