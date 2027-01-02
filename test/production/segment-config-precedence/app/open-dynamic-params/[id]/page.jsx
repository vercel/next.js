export const dynamicParams = true

export default async function Page({ params }) {
  const { id } = await params
  return <p id="open">{id}</p>
}
