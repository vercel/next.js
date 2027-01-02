import { UsePathname } from '../../client'

export async function generateStaticParams() {
  return [{ id: 'known' }]
}

export default function Page() {
  return <UsePathname />
}
