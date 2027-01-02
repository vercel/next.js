import Link from 'next/link'

export const instant = false

export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <section>
      <Link href="/tabs/a">Tab a</Link> <Link href="/tabs/b">Tab b</Link>
      {children}
    </section>
  )
}
