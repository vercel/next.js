export function generateStaticParams() {
  return [{ id: 'a' }]
}

export default function Layout({ children }: { children: React.ReactNode }) {
  return children
}
