import { getCachedValue } from '../../cached'

export function generateStaticParams() {
  return [{ slug: 'prerendered-at-build' }]
}

export default async function OtherSlugPage({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  const { slug } = await params
  return <p id="value">{await getCachedValue(slug)}</p>
}
