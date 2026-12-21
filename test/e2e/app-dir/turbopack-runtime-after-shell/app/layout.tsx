import Script from 'next/script'

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html>
      <head />
      <body>
        <Script
          id="before-interactive"
          strategy="beforeInteractive"
          dangerouslySetInnerHTML={{ __html: 'window.__beforeRan = true' }}
        />
        <p id="shell">shell</p>
        {children}
      </body>
    </html>
  )
}
