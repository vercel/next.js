export function generateStaticParams() {
  // Only the public group is prerendered at build time, and it reads no
  // runtime data, so the route's hints say static requests are enough.
  return [{ group: 'public' }]
}

export default function Layout({ children }: { children: React.ReactNode }) {
  return children
}
