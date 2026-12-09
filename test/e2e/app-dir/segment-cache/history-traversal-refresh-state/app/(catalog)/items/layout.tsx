export default function ItemsLayout({
  sidebar,
  children,
}: {
  sidebar: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <div>
      <aside id="sidebar">{sidebar}</aside>
      <main id="content">{children}</main>
    </div>
  )
}
