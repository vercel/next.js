export async function generateStaticParams() {
  return [{ market: 'de', locale: 'de' }]
}

export default function Layout({ children }: { children: React.ReactNode }) {
  return children
}
