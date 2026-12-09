import Link from 'next/link'

export const dynamic = 'force-dynamic'

export default async function SidebarPage() {
  return (
    <nav>
      <h2 id="sidebar-heading">Sidebar (page)</h2>
      <Link id="go-widget-1" href="/items/widget-1">
        Open Widget 1
      </Link>
    </nav>
  )
}
