export const unstable_paramMatching = { slug: 'not-found' } as const

export function generateStaticParams() {
  return [{ slug: 'accepted' }]
}

export default function Page() {
  return <p>Specific App Router match</p>
}
