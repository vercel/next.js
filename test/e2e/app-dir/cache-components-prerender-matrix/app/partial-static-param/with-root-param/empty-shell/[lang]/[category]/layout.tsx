import { PrerenderMarker } from '../../../../../../components/prerender-marker'
import { Boundary } from '../../../../../../components/boundary'

export async function generateStaticParams() {
  return [{ category: 'shoes' }]
}

// Reads `category` with NO Suspense boundary (the empty-shell tree's
// convention). The marker probes saved resume data without adding a
// Suspense boundary or making any HTML part of the cached shell.
export default async function CategoryLayout({
  children,
  params,
}: {
  children: React.ReactNode
  params: Promise<{ lang: string; category: string }>
}) {
  const { category } = await params

  return (
    <Boundary name={`[category] layout (${category})`}>
      <div id="category">{category}</div>
      <PrerenderMarker params={params} />
      {children}
    </Boundary>
  )
}
