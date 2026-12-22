export default async function FeaturedItem({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  return <p id="featured">{(await params).id}</p>
}
