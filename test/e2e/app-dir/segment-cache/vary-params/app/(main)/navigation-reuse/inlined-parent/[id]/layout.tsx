export function generateStaticParams() {
  return [{ id: 'a' }, { id: 'b' }]
}

export default async function Layout({
  children,
  params,
}: {
  children: React.ReactNode
  params: Promise<{ id: string }>
}) {
  const { id } = await params
  return (
    <>
      <p id="layout-id">{`Inlined layout id: ${id}`}</p>
      {children}
    </>
  )
}
