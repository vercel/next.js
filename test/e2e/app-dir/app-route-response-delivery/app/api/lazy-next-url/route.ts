import { connection, NextRequest, NextResponse } from 'next/server'

export async function GET(req: NextRequest) {
  await connection()
  const initialHost = req.headers.get('host')
  req.headers.set('host', 'mutated.invalid')

  const originalPathname = req.nextUrl.pathname
  const originalSearch = req.nextUrl.search
  req.nextUrl.pathname = '/mutated-path'

  return NextResponse.json({
    initialHost,
    originalPathname,
    originalSearch,
    url: req.url,
    mutatedPathname: req.nextUrl.pathname,
  })
}
