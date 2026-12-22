import { cacheLife } from 'next/cache'

async function getStaticIsrToken() {
  'use cache'

  cacheLife({ revalidate: 3, expire: 5 * 60 })

  return `${Date.now()}-${Math.random()}`
}

export default async function Page() {
  return <p id="token">{await getStaticIsrToken()}</p>
}

export const metadata = {
  title: 'static isr',
  description: 'static isr',
}
