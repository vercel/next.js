export default async function Page({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  return <p>post</p>
}

export async function generateStaticParams() {
  return [{ slug: 'hello' }]
}
