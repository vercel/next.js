export default function RootLayout({ children, slot }) {
  return (
    <html>
      <body>
        <div id="children">{children}</div>
        <div id="slot">{slot}</div>
      </body>
    </html>
  )
}
