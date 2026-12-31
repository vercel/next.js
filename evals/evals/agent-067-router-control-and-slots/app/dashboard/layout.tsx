export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode
  analytics: React.ReactNode
}) {
  return (
    <section>
      <header>Dashboard</header>
      <div>{children}</div>
    </section>
  )
}
