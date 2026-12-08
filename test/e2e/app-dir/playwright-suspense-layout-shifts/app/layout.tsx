export default function Root({ children }: { children: React.ReactNode }) {
  return (
    <html>
      <body style={{ margin: 0 }}>
        {children}
        <footer id="footer" style={{ height: 80 }}>
          Footer
        </footer>
      </body>
    </html>
  )
}
