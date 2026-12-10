import { Suspense } from 'react'

async function Content({
  params,
}: {
  params: Promise<{ market: string; locale: string; slug: string[] }>
}) {
  const { market, locale, slug } = await params
  const pathname = `${market}/${locale}/${Array.isArray(slug) ? slug.join('/') : slug}`
  console.log(`catch-all render: ${pathname}`)

  return <h1>{pathname}</h1>
}

export default function Page({
  params,
}: {
  params: Promise<{ market: string; locale: string; slug: string[] }>
}) {
  return (
    <Suspense fallback={<h1>loading</h1>}>
      <Content params={params} />
    </Suspense>
  )
}
