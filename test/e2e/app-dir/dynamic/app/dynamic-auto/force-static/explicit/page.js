import { cookies } from 'next/headers'

export const dynamic = 'auto'

export default async function Page() {
  const value = (await cookies()).get('dynamic-auto')?.value ?? 'none'

  return (
    <>
      <p id="cookie">{value}</p>
      <p id="now">{Date.now()}</p>
    </>
  )
}
