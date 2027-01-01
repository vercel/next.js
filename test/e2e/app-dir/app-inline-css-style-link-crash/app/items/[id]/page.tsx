import { connection } from 'next/server'

export default async function ItemDetailPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  await connection()
  const { id } = await params
  await new Promise((resolve) => setTimeout(resolve, 1500))

  return (
    <article data-testid="item-detail">
      <h1>Item {id}</h1>
    </article>
  )
}
