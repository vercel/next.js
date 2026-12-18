import { connection } from 'next/server'

export const instant = false

export default async function Page({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  await connection()
  const { slug } = await params
  console.log(`catch-all render: ${slug}`)

  return <h1>{slug}</h1>
}
