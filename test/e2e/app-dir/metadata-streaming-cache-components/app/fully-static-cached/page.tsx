import { cacheLife } from 'next/cache'

async function getStaticCachedToken() {
  'use cache'

  cacheLife({ revalidate: Infinity, expire: Infinity })

  return `${Date.now()}-${Math.random()}`
}

export default async function Page() {
  return <p id="token">{await getStaticCachedToken()}</p>
}

export const metadata = {
  title: 'fully static cached',
  description: 'fully static cached',
}
