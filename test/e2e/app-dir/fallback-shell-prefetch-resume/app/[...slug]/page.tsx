export async function generateStaticParams() {
  return [{ slug: ['seed'] }]
}

export default async function Page({
  params,
}: {
  params: Promise<{ slug: string[] }>
}) {
  const { slug } = await params

  return <h1>{Array.isArray(slug) ? slug.join('/') : slug}</h1>
}
