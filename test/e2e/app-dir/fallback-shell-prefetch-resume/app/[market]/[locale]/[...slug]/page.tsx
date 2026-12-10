import { connection } from 'next/server'

export const instant = false

export default async function Page({
  params,
}: {
  params: Promise<{ market: string; locale: string; slug: string[] }>
}) {
  await connection()
  const { market, locale, slug } = await params
  const pathname = `${market}/${locale}/${Array.isArray(slug) ? slug.join('/') : slug}`
  console.log(`catch-all render: ${pathname}`)

  return <h1>{pathname}</h1>
}
