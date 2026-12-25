import Link from 'next/link'

export default function RootLayout({ children }) {
  return (
    <html>
      <body>
        <style>{'body { background-color: beige; }'}</style>
        <Link id="home-link" href="/" prefetch={false}>
          Home
        </Link>
        <Link
          id="default-not-found-link"
          href="/default-not-found"
          prefetch={false}
        >
          Default 404
        </Link>
        {children}
      </body>
    </html>
  )
}
