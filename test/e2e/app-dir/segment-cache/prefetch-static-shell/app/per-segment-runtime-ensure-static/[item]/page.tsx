import { cookies } from 'next/headers'
import { Suspense } from 'react'

// Runtime data only affects the navigation stage of this route, even when
// it's read earlier.
export const ensureStatic = 'prefetch'

type Params = { item: string }

// Reads session data (cookies), except for the public item.
export default function Page({ params }: { params: Promise<Params> }) {
  return (
    <main>
      <Suspense fallback={<p>Loading account...</p>}>
        <Account params={params} />
      </Suspense>
    </main>
  )
}

async function Account({ params }: { params: Promise<Params> }) {
  const { item } = await params
  if (item === 'public') {
    return <p id="account">Public item</p>
  }
  return (
    <>
      <p id="item">{`Clamped item: ${item}`}</p>
      <Suspense fallback={<p>Loading account details...</p>}>
        <AccountDetails item={item} />
      </Suspense>
    </>
  )
}

async function AccountDetails({ item }: { item: string }) {
  const cookieStore = await cookies()
  return (
    <p id="account">{`Clamped account for ${item}: ${cookieStore.get('account')?.value ?? 'guest'}`}</p>
  )
}
