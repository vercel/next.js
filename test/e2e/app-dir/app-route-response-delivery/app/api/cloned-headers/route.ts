import { connection, NextResponse } from 'next/server'

export async function GET() {
  await connection()
  const res = NextResponse.json({ retained: true })
  const headersRef = res.headers
  res.cookies.set('before_clone', '1')

  // Materialize via clone() and capture the pre-mutation snapshot.
  const cloned = res.clone()
  const clonedCookies = cloned.headers.getSetCookie()
  const clonedAfterHeader = cloned.headers.get('x-after-clone')

  // Mutate the retained headers reference and cookies proxy after clone().
  headersRef.set('x-after-clone', 'live')
  headersRef.set('x-clone-had-after', String(clonedAfterHeader))
  headersRef.set('x-clone-cookie-count', String(clonedCookies.length))
  res.cookies.set('after_clone', '2')

  return res
}
