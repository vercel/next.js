import { recordPageView } from '@/lib/db'

export default async function HomePage() {
  await recordPageView('/')
  return <main>Orders</main>
}
