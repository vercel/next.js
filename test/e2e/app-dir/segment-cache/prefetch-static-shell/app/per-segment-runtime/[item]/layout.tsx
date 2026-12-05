export function generateStaticParams() {
  // Only the public item is prerendered at build time, and it reads no
  // runtime data, so the route's hints say static requests are enough.
  return [{ item: 'public' }]
}

export default function Layout({
  children,
  query,
  sidebar,
}: {
  children: React.ReactNode
  query: React.ReactNode
  sidebar: React.ReactNode
}) {
  return (
    <>
      {children}
      {query}
      {sidebar}
    </>
  )
}
