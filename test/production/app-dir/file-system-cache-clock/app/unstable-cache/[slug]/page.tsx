import { getCachedData } from '../../../lib/data'

// Only this slug is prerendered. The tests request a different one, so its
// entries are written at runtime.
export function generateStaticParams() {
  return [{ slug: 'build' }]
}

export default async function Page({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  const { slug } = await params
  return <p id="data">{await getCachedData(`unstable-cache/${slug}`)}</p>
}
