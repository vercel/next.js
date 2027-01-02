import { NextRequest } from 'next/server'

const loadedPrefix = await Promise.resolve('tla-ready')

export async function GET(req: NextRequest) {
  return Response.json({
    prefix: loadedPrefix,
    n: req.nextUrl.searchParams.get('n'),
  })
}
