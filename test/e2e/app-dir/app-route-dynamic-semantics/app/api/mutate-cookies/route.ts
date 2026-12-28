import { cookies } from 'next/headers'
import { NextResponse } from 'next/server'

export async function POST() {
  const cookieStore = await cookies()
  cookieStore.set('token', 'from-store', { httpOnly: true, path: '/api' })
  cookieStore.set('shared', 'from-store')
  cookieStore.delete('removed')

  const response = NextResponse.json(
    { ok: true },
    {
      status: 201,
      headers: { 'x-custom': 'mutated' },
    }
  )
  response.cookies.set('shared', 'from-response')
  response.cookies.set('only-res', 'yes')
  return response
}
