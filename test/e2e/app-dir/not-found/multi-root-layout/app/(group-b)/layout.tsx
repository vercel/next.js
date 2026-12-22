export default function GroupBLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html lang="en" data-root-layout="group-b">
      <body>
        <div id="layout-b">Layout B</div>
        {children}
      </body>
    </html>
  )
}
