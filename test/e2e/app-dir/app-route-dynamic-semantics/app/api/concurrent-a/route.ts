import { cookies } from 'next/headers'
import { NextRequest } from 'next/server'

export async function GET(req: NextRequest) {
  await new Promise((resolve) => setTimeout(resolve, 15))
  const id = req.headers.get('x-id')
  const q = req.nextUrl.searchParams.get('q')
  if (req.nextUrl.searchParams.get('set') === '1' && id) {
    ;(await cookies()).set(`a-${id}`, q ?? '', { path: '/' })
  }
  return Response.json({ route: 'a', id, q })
}
