import { cookies } from 'next/headers'
import { CookieActionButtons } from './client'

export default async function Page() {
  const cookieStore = await cookies()
  const cookieVal = cookieStore.get('test-cookie')?.value || 'none'
  const renderId = `${Date.now()}-${Math.random()}`

  return (
    <div>
      <p id="render-id">{renderId}</p>
      <p id="cookie-val">Cookie: {cookieVal}</p>
      <CookieActionButtons />
    </div>
  )
}
