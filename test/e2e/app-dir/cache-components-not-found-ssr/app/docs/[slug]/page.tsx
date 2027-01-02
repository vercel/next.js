import { notFound } from 'next/navigation'

export const ensureStatic = 'navigation'

export function generateStaticParams() {
  return [{ slug: 'intro' }]
}

export default async function DocPage({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  const { slug } = await params
  if (slug !== 'intro') {
    notFound()
  }

  return <article id="doc-page">Intro doc</article>
}
