import Link from 'next/link'

export const dynamic = 'force-dynamic'

export default async function ItemDetailPage({
  params,
}: {
  params: Promise<{ itemId: string }>
}) {
  const { itemId } = await params
  return (
    <section>
      <h1 id="item-heading">Item: {itemId}</h1>
      <Link id="go-settings" href="/settings">
        Go to Settings
      </Link>
    </section>
  )
}
