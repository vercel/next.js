import { NextRequest } from 'next/server'

export async function GET(req: NextRequest) {
  return Response.json({
    header: req.headers.get('x-req'),
  })
}
