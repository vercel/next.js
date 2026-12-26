import { cookies, draftMode } from 'next/headers'
import { redirect, permanentRedirect } from 'next/navigation'
import { NextRequest } from 'next/server'

export async function POST(req: NextRequest) {
  if (req.nextUrl.searchParams.get('mutate') === '1') {
    ;(await cookies()).set('flash', 'done', { path: '/' })
  }
  if (req.nextUrl.searchParams.get('draft') === '1') {
    ;(await draftMode()).enable()
  }
  if (req.nextUrl.searchParams.get('perm') === '1') {
    permanentRedirect('/perm-target')
  }
  redirect('/target')
}
