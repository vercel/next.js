export function generateStaticParams() {
  return [{ slug: 'привет' }]
}

export default async function Page({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  const { slug } = await params
  // App Router params are percent-encoded; decode for display.
  return <p id="page">app prerendered {decodeURIComponent(slug)}</p>
}
