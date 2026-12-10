export async function generateStaticParams() {
  return [{ market: 'de', locale: 'de', slug: ['seed'] }]
}

export default async function Page({
  params,
}: {
  params: Promise<{ market: string; locale: string; slug: string[] }>
}) {
  const { market, locale, slug } = await params
  console.log(
    `catch-all render: ${market}/${locale}/${Array.isArray(slug) ? slug.join('/') : slug}`
  )

  return (
    <h1>{`${market}/${locale}/${Array.isArray(slug) ? slug.join('/') : slug}`}</h1>
  )
}
