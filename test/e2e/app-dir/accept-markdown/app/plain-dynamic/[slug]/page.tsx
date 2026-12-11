// A dynamic page without a `markdown` export: `.md` URLs are ordinary params.
export default async function Page({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  const { slug } = await params
  return <p id="slug">{slug}</p>
}
