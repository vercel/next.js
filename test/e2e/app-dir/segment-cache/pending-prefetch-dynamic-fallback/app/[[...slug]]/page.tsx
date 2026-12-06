import Link from 'next/link'

export function generateStaticParams() {
  return [{ slug: [] }, { slug: ['a'] }]
}

export const revalidate = 10

export default async function Page({
  params,
}: {
  params: Promise<{ slug?: string[] }>
}) {
  const { slug } = await params
  const path = '/' + (slug ?? []).join('/')
  // Slow render, like the repro in #102906. Keeps the segment prefetch
  // in flight while the test clicks the link.
  await new Promise((resolve) => setTimeout(resolve, 1000))
  // A fresh destination on every render, so the link always points at an
  // on-demand (not yet prerendered) route.
  const fresh = '/fresh-' + Date.now()
  return (
    <main>
      <h1 id="page-heading">Page: {path}</h1>
      <p id="page-path">{path}</p>
      <Link id="fresh-link" href={fresh}>
        Go to fresh page
      </Link>
    </main>
  )
}
