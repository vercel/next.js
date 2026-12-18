export default function GroupALayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html lang="en" data-root-layout="group-a">
      <body>
        <div id="layout-a">Layout A</div>
        {children}
      </body>
    </html>
  )
}
