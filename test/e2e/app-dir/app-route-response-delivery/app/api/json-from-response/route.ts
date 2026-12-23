import { connection, NextResponse } from 'next/server'

export async function GET(request: Request) {
  await connection()
  if (new URL(request.url).searchParams.has('getter')) {
    let reads = 0
    return NextResponse.json(
      { error: 'invalid_payload' },
      {
        get status() {
          return ++reads === 1 ? 422 : 200
        },
      }
    )
  }
  const upstream = new Response(null, {
    status: 422,
    statusText: 'Unprocessable Entity',
    headers: { 'x-upstream': 'preserved' },
  })
  return NextResponse.json({ error: 'invalid_payload' }, upstream)
}
