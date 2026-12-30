import { NextRequest } from 'next/server'

export async function GET(req: NextRequest) {
  return new Response(
    JSON.stringify({
      header: req.headers.get('x-req'),
      query: req.nextUrl.searchParams.get('q'),
    }),
    {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'x-custom': 'untouched',
      },
    }
  )
}
